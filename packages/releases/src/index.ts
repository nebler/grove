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
import { type Change, type CommitInput, ConflictError, InputError, LimitError, NotFoundError, type Repository } from "grove-store";

// The shapes below mirror @rivet-dev/dynamic-apps-core@0.3.2's createDynamicApps hooks, declared
// here structurally so this package doesn't depend on it.

/** A built app, as Dynamic Apps' builder makes it. The loader checks that SHA-256(bytes) is `hash`. */
export interface Artifact {
  format: string;
  entrypoint: string;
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
  format: string;
  entrypoint: string;
  usesRivetKit: boolean;
  byteLength: number;
  createdAt: number;
  /** The `source` commit it was built from; null if no source was saved before it. */
  source: string | null;
  active: boolean;
}

/** The Repository calls this package makes. grove-store's Repository has them; so can an actor's handle. */
export type ReleaseRepository = Pick<Repository, "commit" | "read" | "list" | "log" | "resolve" | "updateRefs" | "diff" | "limits">;

/** Where the apps' repositories live: in memory, or one Rivet actor each. */
export interface Host {
  /** The app's repository; a new, empty one if `create` and there is none, else null. */
  open(appId: string, create: boolean): Promise<ReleaseRepository | null>;
  /** Makes `to`'s repository a copy of `from`'s as it is now. */
  fork(from: string, to: string): Promise<void>;
}

/**
 * Tells a subscriber that an app's `active` moved. `watch` resolves once the subscription is live
 * and returns its unsubscribe. An implementation calls `changed` after every move, and also after
 * any reconnect that might have missed one: a spurious call costs a reload, a missed one serves a
 * stale release. `moved` is how this process reports the moves it made; a watch fed by the
 * repository's own events (an actor's ref moves) leaves it out.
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

// The store returns a file whole only up to 64 MiB (its READ_BYTES), whatever the host's limits.
const MAX_READ = 64 << 20;

// An app id names a repository, and may come from a user: a letter or digit, then letters,
// digits, ".", "_" and "-", as Artifacts' repository names, but up to 128.
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function checkAppId(appId: string) {
  if (!APP_ID.test(appId)) throw new InputError(`not an app id: ${appId.slice(0, 100)} (a letter or digit, then letters, digits, . _ -, at most 128)`);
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
   * commit. The release published next for this app records it as its source.
   */
  async saveSource(appId: string, files: Record<string, Uint8Array | string>, message = "deploy"): Promise<string> {
    checkAppId(appId);

    const repo = await this.#host.open(appId, true);

    if (repo === null) throw new NotFoundError(`no app ${appId}`);

    const changes: CommitInput["changes"] = { ...files };
    const tip = await repo.resolve(SOURCE);

    if (tip !== null) for (const path of await filesAt(repo, tip, "")) if (!Object.hasOwn(files, path)) changes[path] = null;

    const { commit } = await repo.commit({ branch: SOURCE, expect: tip, changes, message });

    return commit;
  }

  /**
   * Dynamic Apps' publishRelease: stores the release on `releases`, then makes it active. A
   * publish whose buildId and hash are the newest release's reuses it, so a retry after a failed
   * activation stores nothing twice. ConflictError if `active` moved meanwhile (another publish
   * or a rollback): the release is stored, in history, and not active.
   */
  async publishRelease(input: PublishInput): Promise<{ appId: string; release: string }> {
    const { appId, buildId, artifact, createdAt } = input;

    checkAppId(appId);

    if (artifact.byteLength !== artifact.bytes.length) throw new InputError(`artifact.byteLength is ${artifact.byteLength}, its bytes ${artifact.bytes.length}`);

    const repo = await this.#host.open(appId, true);

    if (repo === null) throw new NotFoundError(`no app ${appId}`);

    const max = Math.min(repo.limits.maxFileBytes, MAX_READ);

    if (artifact.bytes.length > max) throw new LimitError(`the artifact is ${artifact.bytes.length} bytes, over the limit of ${max} bytes per release`);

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
        source: await repo.resolve(SOURCE),
      };

      // No expect: two publishes at once both append, each on top of the other.
      ({ commit: release } = await repo.commit({
        branch: RELEASES,
        changes: { [ARTIFACT_FILE]: artifact.bytes, [META_FILE]: JSON.stringify(meta) },
        message: `release ${buildId}`,
      }));
    }

    const active = await repo.resolve(ACTIVE);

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

    if (!(await inHistory(repo, release))) throw new NotFoundError(`${appId}: no release ${release.slice(0, 100)}`);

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

  /** A new app `to` with `from`'s source, releases and active release; it diverges from here. */
  async remix(from: string, to: string): Promise<void> {
    checkAppId(from);
    checkAppId(to);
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

/** Whether `oid` is a commit on `releases`: a page of the log at a time, newest first. */
async function inHistory(repo: ReleaseRepository, oid: string): Promise<boolean> {
  const page = 1000;

  for (let offset = 0; ; offset += page) {
    const commits = await repo.log(RELEASES, { limit: page, offset });

    if (commits.some((c) => c.oid === oid)) return true;

    if (commits.length < page) return false;
  }
}

async function sourceOf(repo: ReleaseRepository, appId: string, release: string): Promise<string> {
  const meta = (await inHistory(repo, release)) ? await readMeta(repo, release) : null;

  if (meta === null) throw new NotFoundError(`${appId}: no release ${release.slice(0, 100)}`);

  if (meta.source === null) throw new NotFoundError(`${appId}: release ${release} has no saved source`);

  return meta.source;
}

/** Every file's path under `dir` at `commit`. */
async function filesAt(repo: ReleaseRepository, commit: string, dir: string): Promise<string[]> {
  const out: string[] = [];

  for (const e of await repo.list(commit, dir)) {
    const path = dir === "" ? e.name : `${dir}/${e.name}`;

    // A directory's mode, as git writes it in a tree.
    if (e.mode === "40000") out.push(...(await filesAt(repo, commit, path)));
    else out.push(path);
  }

  return out;
}
