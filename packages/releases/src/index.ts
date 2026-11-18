// grove-releases: the releases of generated apps (Rivet's Dynamic Apps) in grove-store. Each app is
// one repository with three branches:
//
//   source    the app's files, one commit per deploy (`saveSource`)
//   releases  one commit per published release, append-only: the built artifact's bytes and its
//             fields, and the `source` commit it was built from
//   active    one commit of `releases`; moving it is activation
//
// A release's id is its commit on `releases`. Publishing stores the release, then moves `active`
// to it: the artifact is whole and durable before it is served, and activation is one ref move.
// Every release stays reachable from `releases`, so gc never collects one a rollback may need.
// A remix is the host's fork of the repository: the fork's `active` already names a stored artifact.
//
// This package uses only the store's direct calls (commit, read, log, diff, ref moves), not git.
import { createHash } from "node:crypto";
import { type Change, type CommitInput, ConflictError, InputError, LimitError, MAX_PATH, NotFoundError, type Repository } from "grove-store";

// The shapes below mirror @rivet-dev/dynamic-apps-core@0.3.2's createDynamicApps hooks, declared
// here structurally so this package doesn't depend on it. demo/dynamic-apps typechecks them
// against the package's own types.

/**
 * A built app, as Dynamic Apps' builder makes it. Its loader refuses one whose `hash` isn't the
 * lowercase hex SHA-256 of `bytes`, that is empty, or that uses RivetKit without a server environment.
 */
export interface Artifact {
  format: "dynamic-apps-direct-v2";
  entrypoint: "direct-v2/main.mjs";
  hash: string;
  bytes: Uint8Array;
  byteLength: number;
  usesRivetKit: boolean;
}

/** publishRelease's input. `buildId` hashes the files and the builder, not the app id. */
export interface PublishInput {
  appId: string;
  buildId: string;
  artifact: Artifact;
  createdAt: number;
}

/**
 * What a publish may be told: the `source` commit (saveSource's) the artifact was built from.
 * Dynamic Apps passes deployApp's second argument here. Without it, the release records whatever
 * `source` points at when it is stored, which another deploy at once may have moved.
 */
export interface PublishOptions {
  source?: string;
}

/** What loadActiveRelease returns. `release` is at most 256 bytes; a commit id is 40. */
export interface ActiveRelease {
  appId: string;
  release: string;
  artifact: Artifact;
  maxRequestBytes: number;
  maxResponseBytes: number;
}

/** A release in an app's history. */
export interface Release {
  release: string;
  buildId: string;
  hash: string;
  format: Artifact["format"];
  entrypoint: Artifact["entrypoint"];
  usesRivetKit: boolean;
  byteLength: number;
  createdAt: number;
  /** The `source` commit it was built from; null if no source was saved before it. */
  source: string | null;
  active: boolean;
}

/**
 * The calls this package makes of an app's repository: grove-store's direct calls, and two that walk
 * the repository, which a host runs where the repository is (on Rivet, inside the app's actor), so
 * each is one call. `releaseRepository` makes one of a Repository in this process.
 */
export interface ReleaseRepository extends Pick<Repository, "commit" | "read" | "log" | "resolve" | "updateRefs" | "diff"> {
  /** `inHistory` below. */
  inHistory(branch: string, oid: string): Promise<boolean>;
  /** `filesAt` below. */
  files(commit: string): Promise<string[]>;
}

/** Where the apps' repositories live: in memory, or one Rivet actor each. */
export interface Host {
  /** The largest artifact a release may hold: the largest file the host's repositories store. */
  readonly maxArtifactBytes: number;
  /** The app's repository; a new, empty one if `create` and there is none, else null. */
  open(appId: string, create: boolean): Promise<ReleaseRepository | null>;
  /** Makes `to`'s repository a copy of `from`'s as it is now. ConflictError if `to` exists by then. */
  fork(from: string, to: string): Promise<void>;
}

/** The most files a source may hold: Dynamic Apps' own (`maxFiles`, fixed at 2,000 in 0.3.2). */
export const MAX_SOURCE_FILES = 2_000;

/** How far back from a branch's tip `inHistory` looks: a release or source older than this many commits isn't found. */
export const HISTORY_DEPTH = 10_000;

/** Whether `oid` is one of the newest HISTORY_DEPTH commits on `branch`, back along first parents. One walk from the tip. */
export async function inHistory(repo: Pick<Repository, "resolve" | "readCommit">, branch: string, oid: string): Promise<boolean> {
  let at = await repo.resolve(branch);

  for (let i = 0; at !== null && i < HISTORY_DEPTH; i++) {
    if (at === oid) return true;

    at = (await repo.readCommit(at))?.parents[0] ?? null;
  }

  return false;
}

/** Every file's path at `commit`. */
export async function filesAt(repo: Pick<Repository, "list">, commit: string, dir = ""): Promise<string[]> {
  const out: string[] = [];

  for (const e of await repo.list(commit, dir)) {
    const path = dir === "" ? e.name : `${dir}/${e.name}`;

    // A directory's mode, as git writes it in a tree.
    if (e.mode === "40000") out.push(...(await filesAt(repo, commit, path)));
    else out.push(path);
  }

  return out;
}

/** A ReleaseRepository over a Repository in this process. */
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

/**
 * Tells a subscriber that an app's `active` moved: `changed` after every move. A watch whose
 * subscription is a connection calls `changed` each time the connection opens, the first time
 * included, since moves made while none was open are not sent: a move made then is not missed, at
 * the cost of a reload (one sent on an open connection is the connection's to deliver). It never stays dead: a connection that fails or drops is tried again until
 * unsubscribed. `watch` returns the unsubscribe once the subscription is live, or once its first
 * try has failed in any way (on Rivet: no actor yet, a refused connection, no answer in 20 s);
 * then the first open calls `changed`.
 * `moved` is how this process reports the moves it made; a watch fed by the repository's own
 * events (an actor's ref moves) leaves it out.
 */
export interface Watch {
  watch(appId: string, changed: () => void): Promise<() => void>;
  moved?(appId: string): void;
}

/** A Watch within one process: `moved` calls each of the app's subscribers. It never disconnects. */
export class LocalWatch implements Watch {
  readonly #subscribers = new Map<string, Set<() => void>>();

  async watch(appId: string, changed: () => void): Promise<() => void> {
    const set = this.#subscribers.get(appId) ?? new Set();

    this.#subscribers.set(appId, set);

    // A Set holds a function once; wrapping it lets one function subscribe twice and unsubscribe each.
    const entry = () => changed();

    set.add(entry);

    return () => {
      set.delete(entry);

      if (set.size === 0 && this.#subscribers.get(appId) === set) this.#subscribers.delete(appId);
    };
  }

  moved(appId: string): void {
    for (const changed of this.#subscribers.get(appId) ?? []) changed();
  }
}

/** The request and response sizes a loaded app is served with. */
export interface ServeLimits {
  maxRequestBytes: number;
  maxResponseBytes: number;
}

const SOURCE = "refs/heads/source";
const RELEASES = "refs/heads/releases";
const ACTIVE = "refs/heads/active";
const ARTIFACT_FILE = "artifact";
const META_FILE = "release.json";

// An app id names a repository, and may come from a user. Dynamic Apps' own rule
// (validateAppId), so no app stored here is one its router or loader refuses.
const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

function checkAppId(appId: string) {
  if (!APP_ID.test(appId)) throw new InputError(`not an app id: ${appId.slice(0, 100)} (a lowercase letter or digit, then lowercase letters, digits and -, at most 63)`);
}

/** Refuses an artifact Dynamic Apps' loader would refuse (verifyActiveRelease): stored, it could never be served. */
function checkArtifact(artifact: Artifact) {
  if (artifact.byteLength !== artifact.bytes.length) throw new InputError(`artifact.byteLength is ${artifact.byteLength}, its bytes ${artifact.bytes.length}`);

  if (artifact.bytes.length === 0) throw new InputError("the artifact is empty");

  if (createHash("sha256").update(artifact.bytes).digest("hex") !== artifact.hash) throw new InputError("artifact.hash is not the SHA-256 of its bytes (lowercase hex)");

  // Such an app is served only with a server environment for its actors, which this store doesn't keep.
  if (artifact.usesRivetKit) throw new InputError("apps that define their own actors (usesRivetKit) are not supported");
}

/** The fields release.json keeps: a Release without its id and whether it is active. */
type Meta = Omit<Release, "release" | "active">;

function parseMeta(data: Uint8Array): Meta {
  // SAFETY: release.json is written only by `publishRelease`, on a branch no user file reaches.
  return JSON.parse(Buffer.from(data).toString("utf8")) as Meta;
}

/** The releases of every app on one host, and Dynamic Apps' three hooks over them. */
export class Releases {
  readonly #host: Host;
  readonly #watch: Watch;
  readonly #serve: ServeLimits;

  constructor(host: Host, watch: Watch, serve: ServeLimits) {
    this.#host = host;
    this.#watch = watch;
    this.#serve = serve;
  }

  async #repo(appId: string): Promise<ReleaseRepository> {
    checkAppId(appId);

    const repo = await this.#host.open(appId, false);

    if (repo === null) throw new NotFoundError(`no app ${appId}`);

    return repo;
  }

  /**
   * Commits `files` as the app's whole source: paths not in `files` are deleted. Returns the
   * commit, for the publish of what was built from it (`PublishOptions.source`).
   */
  async saveSource(appId: string, files: Record<string, Uint8Array | string>, message = "deploy"): Promise<string> {
    checkAppId(appId);

    const written = Object.keys(files);

    // Before anything is created or a path is looked at past its length: names are a user's.
    if (written.length > MAX_SOURCE_FILES) throw new LimitError(`${written.length} files, over the limit of ${MAX_SOURCE_FILES} per source`);

    for (const path of written) if (path.length > MAX_PATH || Buffer.byteLength(path) > MAX_PATH) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH} bytes`);

    const repo = await this.#host.open(appId, true);

    if (repo === null) throw new NotFoundError(`no app ${appId}`);

    const tip = await repo.resolve(SOURCE);
    const entries: [string, Uint8Array | string | null][] = Object.entries(files);
    const sorted = written.toSorted();

    // A file where a written path's directory is ("a" for "a/b.ts") is replaced by that write; deleting it too is refused.
    // (A directory where a file is written, "a/b.ts" for "a", the store takes with its files' deletions.)
    if (tip !== null) for (const path of await repo.files(tip)) if (!Object.hasOwn(files, path) && !hasUnder(sorted, path)) entries.push([path, null]);

    // fromEntries defines each path as a key, `__proto__` too, where assigning it would set the prototype.
    const changes: CommitInput["changes"] = Object.fromEntries(entries);
    const { commit } = await repo.commit({ branch: SOURCE, expect: tip, changes, message });

    return commit;
  }

  /**
   * Dynamic Apps' publishRelease: stores the release on `releases`, then moves `active` from where
   * it was when the publish began. A publish whose buildId and hash are the newest release's
   * reuses it, so a retry after a failed activation stores nothing twice. ConflictError if
   * `active` moved while this one stored (another publish or a rollback, which then stands): the
   * release is stored, in history, and not active. `options.source` names the source it was built
   * from; NotFoundError if that isn't one of the newest HISTORY_DEPTH commits of the app's `source`.
   */
  async publishRelease(input: PublishInput, options?: PublishOptions): Promise<{ appId: string; release: string }> {
    const { appId, buildId, artifact, createdAt } = input;
    const max = this.#host.maxArtifactBytes;

    checkAppId(appId);

    // Before the hash, and before the app's repository is created.
    if (artifact.bytes.length > max) throw new LimitError(`the artifact is ${artifact.bytes.length} bytes, over the limit of ${max} bytes per release`);

    checkArtifact(artifact);

    // A source names a commit of an app that exists: a first publish told one creates nothing.
    const repo = await this.#host.open(appId, options?.source === undefined);

    if (repo === null) throw new NotFoundError(`${appId}: no source commit ${options?.source?.slice(0, 100)} (no app ${appId})`);

    // Read first: storing is the slow step, and what moves `active` meanwhile must not be overwritten.
    const active = await repo.resolve(ACTIVE);
    const tip = await repo.resolve(SOURCE);
    const source = options?.source ?? tip;

    if (options?.source !== undefined && options.source !== tip && !(await repo.inHistory(SOURCE, options.source))) throw new NotFoundError(`${appId}: no source commit ${options.source.slice(0, 100)} in the newest ${HISTORY_DEPTH} (older ones aren't searched)`);

    const newest = await repo.resolve(RELEASES);
    const same = newest === null ? null : await readMeta(repo, newest);
    let release: string;

    if (newest !== null && same?.buildId === buildId && same.hash === artifact.hash) {
      release = newest;
    } else {
      const meta: Meta = {
        buildId,
        hash: artifact.hash,
        format: artifact.format,
        entrypoint: artifact.entrypoint,
        usesRivetKit: artifact.usesRivetKit,
        byteLength: artifact.byteLength,
        createdAt,
        source,
      };

      // No expect: two publishes at once both append, each on top of the other.
      ({ commit: release } = await repo.commit({
        branch: RELEASES,
        changes: { [ARTIFACT_FILE]: artifact.bytes, [META_FILE]: JSON.stringify(meta) },
        message: `release ${buildId}`,
      }));
    }

    if (active !== release) await this.#activate(appId, repo, release, active);

    return { appId, release };
  }

  /** Dynamic Apps' loadActiveRelease: the active release, bytes whole; undefined if the app has none. */
  async loadActiveRelease(appId: string): Promise<ActiveRelease | undefined> {
    checkAppId(appId);

    const repo = await this.#host.open(appId, false);
    const release = repo === null ? null : await repo.resolve(ACTIVE);

    if (repo === null || release === null) return undefined;

    const [meta, bytes] = [await readMeta(repo, release), await repo.read(release, ARTIFACT_FILE)];

    if (meta === null || bytes === null) throw new NotFoundError(`${appId}: active release ${release} has no artifact`);

    const artifact: Artifact = { format: meta.format, entrypoint: meta.entrypoint, hash: meta.hash, bytes, byteLength: bytes.length, usesRivetKit: meta.usesRivetKit };

    return { appId, release, artifact, ...this.#serve };
  }

  /** Dynamic Apps' watchActiveRelease: calls `invalidate` after the app's `active` moves. */
  watchActiveRelease(appId: string, invalidate: () => void): Promise<() => void> {
    checkAppId(appId);

    return this.#watch.watch(appId, invalidate);
  }

  /**
   * Makes an earlier (or later) release active again. `expect` is the release the caller saw
   * active; left out, the one active now. ConflictError if `active` is elsewhere, so of two
   * rollbacks at once one wins and the other is told. NotFoundError for an id not in history.
   */
  async rollback(appId: string, release: string, expect?: string): Promise<void> {
    const repo = await this.#repo(appId);
    const active = expect ?? (await repo.resolve(ACTIVE));

    if (!(await repo.inHistory(RELEASES, release))) throw new NotFoundError(notARelease(appId, release));

    if (active === release && expect === undefined) return;

    await this.#activate(appId, repo, release, active);
  }

  /** The app's releases, newest first, from `offset`. */
  async history(appId: string, opts: { limit?: number; offset?: number } = {}): Promise<Release[]> {
    const repo = await this.#repo(appId);

    if ((await repo.resolve(RELEASES)) === null) return [];

    const active = await repo.resolve(ACTIVE);
    const out: Release[] = [];

    for (const c of await repo.log(RELEASES, opts)) {
      const meta = await readMeta(repo, c.oid);

      if (meta === null) throw new NotFoundError(`release ${c.oid} has no ${META_FILE}`);

      out.push({ release: c.oid, ...meta, active: c.oid === active });
    }

    return out;
  }

  /** The source files that differ between two releases, sorted; NotFoundError if either has no source. */
  async changes(appId: string, from: string, to: string): Promise<Change[]> {
    const repo = await this.#repo(appId);
    const [a, b] = [await sourceOf(repo, appId, from), await sourceOf(repo, appId, to)];

    return repo.diff(a, b);
  }

  /**
   * A new app `to` with `from`'s source, releases and active release; it diverges from here.
   * `from` needs an active release: an app without one has nothing for its copy to load.
   */
  async remix(from: string, to: string): Promise<void> {
    const repo = await this.#repo(from);

    checkAppId(to);

    if ((await repo.resolve(ACTIVE)) === null) throw new NotFoundError(`app ${from} has no release to remix`);

    if ((await this.#host.open(to, false)) !== null) throw new InputError(`app ${to} exists`);

    await this.#host.fork(from, to);
  }

  async #activate(appId: string, repo: ReleaseRepository, release: string, expect: string | null) {
    const { results } = await repo.updateRefs([{ name: ACTIVE, expect, to: release }]);
    const r = results[0];

    if (!r?.ok) {
      const now = await repo.resolve(ACTIVE);

      if (now !== expect) throw new ConflictError(ACTIVE, expect, now);

      throw new InputError(`${appId}: can't activate ${release}: ${r?.reason ?? "no result"}`);
    }

    this.#watch.moved?.(appId);
  }
}

async function readMeta(repo: ReleaseRepository, release: string): Promise<Meta | null> {
  const data = await repo.read(release, META_FILE);

  return data === null ? null : parseMeta(data);
}

/** Not found by `inHistory`: no such release, or one older than it searches, which it can't tell apart. */
const notARelease = (appId: string, release: string) => `${appId}: no release ${release.slice(0, 100)} in the newest ${HISTORY_DEPTH} (older ones aren't searched)`;

async function sourceOf(repo: ReleaseRepository, appId: string, release: string): Promise<string> {
  const meta = (await repo.inHistory(RELEASES, release)) ? await readMeta(repo, release) : null;

  if (meta === null) throw new NotFoundError(notARelease(appId, release));

  if (meta.source === null) throw new NotFoundError(`${appId}: release ${release} has no saved source`);

  return meta.source;
}

/**
 * Whether one of `sorted` is under the directory `dir`. The paths that start with `dir/` are
 * together in sorted order, so a binary search finds the first: work in `dir`'s length times log n,
 * where listing every path's directories would be its length squared.
 */
function hasUnder(sorted: string[], dir: string): boolean {
  const prefix = `${dir}/`;
  let lo = 0;
  let hi = sorted.length;

  while (lo < hi) {
    const mid = (lo + hi) >> 1;

    if ((sorted[mid] ?? "") < prefix) lo = mid + 1;
    else hi = mid;
  }

  return sorted[lo]?.startsWith(prefix) ?? false;
}
