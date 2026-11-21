import { createHash } from "node:crypto";
import { type Change, type CommitInput, ConflictError, InputError, LimitError, MAX_PATH, NotFoundError, type Repository } from "grove-store";

export interface Artifact {
  format: "dynamic-apps-direct-v2";
  entrypoint: "direct-v2/main.mjs";
  hash: string;
  bytes: Uint8Array;
  byteLength: number;
  usesRivetKit: boolean;
}

export interface PublishInput {
  appId: string;
  buildId: string;
  artifact: Artifact;
  createdAt: number;
}

export interface PublishOptions {
  source?: string;
}

export interface ActiveRelease {
  appId: string;
  release: string;
  artifact: Artifact;
  maxRequestBytes: number;
  maxResponseBytes: number;
}

export interface Release {
  release: string;
  buildId: string;
  hash: string;
  format: Artifact["format"];
  entrypoint: Artifact["entrypoint"];
  usesRivetKit: boolean;
  byteLength: number;
  createdAt: number;
  source: string | null;
  active: boolean;
}

export interface ReleaseRepository extends Pick<Repository, "commit" | "read" | "log" | "resolve" | "updateRefs" | "diff"> {
  inHistory(branch: string, oid: string): Promise<boolean>;
  files(commit: string): Promise<string[]>;
}

export interface Host {
  readonly maxArtifactBytes: number;
  open(appId: string, create: boolean): Promise<ReleaseRepository | null>;
  fork(from: string, to: string): Promise<void>;
}

export const MAX_SOURCE_FILES = 2_000;

export const HISTORY_DEPTH = 10_000;

export function inHistory(repo: Pick<Repository, "hasFirstParent">, branch: string, oid: string): Promise<boolean> {
  return repo.hasFirstParent(branch, oid, HISTORY_DEPTH);
}

export function filesAt(repo: Pick<Repository, "filePaths">, commit: string, dir = ""): Promise<string[]> {
  return repo.filePaths(commit, dir);
}

export function releaseRepository(r: Repository): ReleaseRepository {
  return {
    commit: (c) => r.commit(c),
    read: (ref, path) => r.read(ref, path),
    log: (ref, opts) => r.log(ref, opts),
    resolve: (ref) => r.resolve(ref),
    updateRefs: (moves) => r.updateRefs(moves),
    diff: (from, to) => r.diff(from, to),
    inHistory: (branch, oid) => inHistory(r, branch, oid),
    files: (commit) => filesAt(r, commit),
  };
}

export interface Watch {
  watch(appId: string, changed: () => void): Promise<() => void>;
  moved?(appId: string): void;
}

export class LocalWatch implements Watch {
  readonly #subscribers = new Map<string, Set<() => void>>();

  async watch(appId: string, changed: () => void): Promise<() => void> {
    const subscribers = this.#subscribers.get(appId) ?? new Set();

    this.#subscribers.set(appId, subscribers);

    const uniqueSubscription = () => changed();

    subscribers.add(uniqueSubscription);

    return () => {
      subscribers.delete(uniqueSubscription);

      if (subscribers.size === 0 && this.#subscribers.get(appId) === subscribers) this.#subscribers.delete(appId);
    };
  }

  moved(appId: string): void {
    for (const changed of this.#subscribers.get(appId) ?? []) changed();
  }
}

export interface ServeLimits {
  maxRequestBytes: number;
  maxResponseBytes: number;
}

const SOURCE_BRANCH = "refs/heads/source";
const RELEASES_BRANCH = "refs/heads/releases";
const ACTIVE_BRANCH = "refs/heads/active";
const ARTIFACT_FILE = "artifact";
const RELEASE_META_FILE = "release.json";

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

function assertValidAppId(appId: string) {
  if (!APP_ID_PATTERN.test(appId)) throw new InputError(`not an app id: ${appId.slice(0, 100)} (a lowercase letter or digit, then lowercase letters, digits and -, at most 63)`);
}

function assertValidArtifact(artifact: Artifact) {
  if (artifact.byteLength !== artifact.bytes.length) throw new InputError(`artifact.byteLength is ${artifact.byteLength}, its bytes ${artifact.bytes.length}`);

  if (artifact.bytes.length === 0) throw new InputError("the artifact is empty");

  if (createHash("sha256").update(artifact.bytes).digest("hex") !== artifact.hash) throw new InputError("artifact.hash is not the SHA-256 of its bytes (lowercase hex)");

  if (artifact.usesRivetKit) throw new InputError("apps that define their own actors (usesRivetKit) are not supported");
}

type ReleaseMetadata = Omit<Release, "release" | "active">;

function parseReleaseMetadata(data: Uint8Array): ReleaseMetadata {
  // SAFETY: release.json is written only by `publishRelease`, on a branch no user file reaches.
  return JSON.parse(Buffer.from(data).toString("utf8")) as ReleaseMetadata;
}

export class Releases {
  readonly #host: Host;
  readonly #watch: Watch;
  readonly #serve: ServeLimits;

  constructor(host: Host, watch: Watch, serve: ServeLimits) {
    this.#host = host;
    this.#watch = watch;
    this.#serve = serve;
  }

  async #openExistingRepo(appId: string): Promise<ReleaseRepository> {
    assertValidAppId(appId);

    const repo = await this.#host.open(appId, false);

    if (repo === null) throw new NotFoundError(`no app ${appId}`);

    return repo;
  }

  async saveSource(appId: string, files: Record<string, Uint8Array | string>, message = "deploy"): Promise<string> {
    assertValidAppId(appId);

    const writtenPaths = Object.keys(files);

    if (writtenPaths.length > MAX_SOURCE_FILES) throw new LimitError(`${writtenPaths.length} files, over the limit of ${MAX_SOURCE_FILES} per source`);

    for (const path of writtenPaths) if (path.length > MAX_PATH || Buffer.byteLength(path) > MAX_PATH) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH} bytes`);

    const repo = await this.#host.open(appId, true);

    if (repo === null) throw new NotFoundError(`no app ${appId}`);

    const previousTip = await repo.resolve(SOURCE_BRANCH);
    const changes = await buildSourceChanges(repo, previousTip, files, writtenPaths);
    const { commit } = await repo.commit({ branch: SOURCE_BRANCH, expect: previousTip, changes, message });

    return commit;
  }

  async publishRelease(input: PublishInput, options?: PublishOptions): Promise<{ appId: string; release: string }> {
    const { appId, buildId, artifact, createdAt } = input;
    const maxArtifactBytes = this.#host.maxArtifactBytes;

    assertValidAppId(appId);

    if (artifact.bytes.length > maxArtifactBytes) throw new LimitError(`the artifact is ${artifact.bytes.length} bytes, over the limit of ${maxArtifactBytes} bytes per release`);

    assertValidArtifact(artifact);

    const createIfMissing = options?.source === undefined;
    const repo = await this.#host.open(appId, createIfMissing);

    if (repo === null) throw new NotFoundError(`${appId}: no source commit ${options?.source?.slice(0, 100)} (no app ${appId})`);

    const expectedActive = await repo.resolve(ACTIVE_BRANCH);
    const sourceCommit = await resolveSourceCommit(repo, appId, options?.source);
    const release = await appendOrReuseRelease(repo, { buildId, artifact, createdAt }, sourceCommit);

    if (expectedActive !== release) await this.#activate(appId, repo, release, expectedActive);

    return { appId, release };
  }

  async loadActiveRelease(appId: string): Promise<ActiveRelease | undefined> {
    assertValidAppId(appId);

    const repo = await this.#host.open(appId, false);
    const release = repo === null ? null : await repo.resolve(ACTIVE_BRANCH);

    if (repo === null || release === null) return undefined;

    const [meta, bytes] = [await readReleaseMetadata(repo, release), await repo.read(release, ARTIFACT_FILE)];

    if (meta === null || bytes === null) throw new NotFoundError(`${appId}: active release ${release} has no artifact`);

    const artifact: Artifact = { format: meta.format, entrypoint: meta.entrypoint, hash: meta.hash, bytes, byteLength: bytes.length, usesRivetKit: meta.usesRivetKit };

    return { appId, release, artifact, ...this.#serve };
  }

  watchActiveRelease(appId: string, invalidate: () => void): Promise<() => void> {
    assertValidAppId(appId);

    return this.#watch.watch(appId, invalidate);
  }

  async rollback(appId: string, release: string, expect?: string): Promise<void> {
    const repo = await this.#openExistingRepo(appId);
    const expectedActive = expect ?? (await repo.resolve(ACTIVE_BRANCH));

    if (!(await repo.inHistory(RELEASES_BRANCH, release))) throw new NotFoundError(releaseNotFoundMessage(appId, release));

    if (expectedActive === release && expect === undefined) return;

    await this.#activate(appId, repo, release, expectedActive);
  }

  async history(appId: string, opts: { limit?: number; offset?: number } = {}): Promise<Release[]> {
    const repo = await this.#openExistingRepo(appId);

    if ((await repo.resolve(RELEASES_BRANCH)) === null) return [];

    const activeRelease = await repo.resolve(ACTIVE_BRANCH);
    const releases: Release[] = [];

    for (const commit of await repo.log(RELEASES_BRANCH, opts)) {
      const meta = await readReleaseMetadata(repo, commit.oid);

      if (meta === null) throw new NotFoundError(`release ${commit.oid} has no ${RELEASE_META_FILE}`);

      releases.push({ release: commit.oid, ...meta, active: commit.oid === activeRelease });
    }

    return releases;
  }

  async changes(appId: string, from: string, to: string): Promise<Change[]> {
    const repo = await this.#openExistingRepo(appId);
    const [fromSource, toSource] = [await sourceCommitOf(repo, appId, from), await sourceCommitOf(repo, appId, to)];

    return repo.diff(fromSource, toSource);
  }

  async remix(from: string, to: string): Promise<void> {
    const repo = await this.#openExistingRepo(from);

    assertValidAppId(to);

    if ((await repo.resolve(ACTIVE_BRANCH)) === null) throw new NotFoundError(`app ${from} has no release to remix`);

    if ((await this.#host.open(to, false)) !== null) throw new InputError(`app ${to} exists`);

    await this.#host.fork(from, to);
  }

  async #activate(appId: string, repo: ReleaseRepository, release: string, expectedActive: string | null) {
    const { results } = await repo.updateRefs([{ name: ACTIVE_BRANCH, expect: expectedActive, to: release }]);
    const moveResult = results[0];

    if (!moveResult?.ok) {
      const currentActive = await repo.resolve(ACTIVE_BRANCH);

      if (currentActive !== expectedActive) throw new ConflictError(ACTIVE_BRANCH, expectedActive, currentActive);

      throw new InputError(`${appId}: can't activate ${release}: ${moveResult?.reason ?? "no result"}`);
    }

    this.#watch.moved?.(appId);
  }
}

async function buildSourceChanges(
  repo: ReleaseRepository,
  previousTip: string | null,
  files: Record<string, Uint8Array | string>,
  writtenPaths: string[],
): Promise<CommitInput["changes"]> {
  const entries: [string, Uint8Array | string | null][] = Object.entries(files);
  const sortedWrittenPaths = writtenPaths.toSorted();

  if (previousTip !== null) {
    for (const existingPath of await repo.files(previousTip)) {
      if (!Object.hasOwn(files, existingPath) && !hasPathUnderDirectory(sortedWrittenPaths, existingPath)) {
        entries.push([existingPath, null]);
      }
    }
  }

  return Object.fromEntries(entries);
}

async function resolveSourceCommit(repo: ReleaseRepository, appId: string, requestedSource: string | undefined): Promise<string | null> {
  const sourceTip = await repo.resolve(SOURCE_BRANCH);

  if (requestedSource === undefined) return sourceTip;

  if (requestedSource !== sourceTip && !(await repo.inHistory(SOURCE_BRANCH, requestedSource))) {
    throw new NotFoundError(`${appId}: no source commit ${requestedSource.slice(0, 100)} in the newest ${HISTORY_DEPTH} (older ones aren't searched)`);
  }

  return requestedSource;
}

async function appendOrReuseRelease(
  repo: ReleaseRepository,
  releaseInput: Pick<PublishInput, "buildId" | "artifact" | "createdAt">,
  sourceCommit: string | null,
): Promise<string> {
  const { buildId, artifact, createdAt } = releaseInput;
  const newestRelease = await repo.resolve(RELEASES_BRANCH);
  const newestMeta = newestRelease === null ? null : await readReleaseMetadata(repo, newestRelease);

  if (newestRelease !== null && newestMeta?.buildId === buildId && newestMeta.hash === artifact.hash) {
    return newestRelease;
  }

  const meta: ReleaseMetadata = {
    buildId,
    hash: artifact.hash,
    format: artifact.format,
    entrypoint: artifact.entrypoint,
    usesRivetKit: artifact.usesRivetKit,
    byteLength: artifact.byteLength,
    createdAt,
    source: sourceCommit,
  };

  const { commit } = await repo.commit({
    branch: RELEASES_BRANCH,
    changes: { [ARTIFACT_FILE]: artifact.bytes, [RELEASE_META_FILE]: JSON.stringify(meta) },
    message: `release ${buildId}`,
  });

  return commit;
}

async function readReleaseMetadata(repo: ReleaseRepository, release: string): Promise<ReleaseMetadata | null> {
  const data = await repo.read(release, RELEASE_META_FILE);

  return data === null ? null : parseReleaseMetadata(data);
}

const releaseNotFoundMessage = (appId: string, release: string) => `${appId}: no release ${release.slice(0, 100)} in the newest ${HISTORY_DEPTH} (older ones aren't searched)`;

async function sourceCommitOf(repo: ReleaseRepository, appId: string, release: string): Promise<string> {
  const meta = (await repo.inHistory(RELEASES_BRANCH, release)) ? await readReleaseMetadata(repo, release) : null;

  if (meta === null) throw new NotFoundError(releaseNotFoundMessage(appId, release));

  if (meta.source === null) throw new NotFoundError(`${appId}: release ${release} has no saved source`);

  return meta.source;
}

function hasPathUnderDirectory(sortedPaths: string[], dirPath: string): boolean {
  const dirPrefix = `${dirPath}/`;
  let low = 0;
  let high = sortedPaths.length;

  while (low < high) {
    const mid = (low + high) >> 1;

    if ((sortedPaths[mid] ?? "") < dirPrefix) low = mid + 1;
    else high = mid;
  }

  return sortedPaths[low]?.startsWith(dirPrefix) ?? false;
}
