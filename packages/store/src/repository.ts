// A repository in one SQL database: git's objects and refs, files and history over them, packs in
// and out. A host keeps one Repository per database for the database's life (an actor's, a Durable
// Object's), because its lock (lock.ts) is what keeps gc apart from every request: every public
// method takes the lock, and none calls another. A git request calls several in turn, each with
// its own share (git-http.ts says why a gc between them is safe).
//
// Each public method is a door. It checks its arguments before any work, then makes the request's
// Db (db.ts) with a meter (meter.ts) of a push's, a fetch's or a host call's allowance. gitHttp
// passes one meter to every method a git request calls.
import { type Admission, type AdmissionKind, type Release, checkAdmissionLimits, worstCase } from "./admission.js";
import { type CommitInput, checkCommit, writeCommit } from "./commit.js";
import { Db } from "./db.js";
import { BusyError, InputError, ReadOnlyError } from "./errors.js";
import { MAX_PATH, type PathStat, filePaths, listDir, peel, peelMany, readFile, resolve, statPath } from "./files.js";
import type { ObjectType, TreeEntry } from "./format/objects.js";
import { validRefName } from "./format/requests.js";
import { type GcResult, collectGarbage } from "./gc.js";
import { Lock, endsOnReturn, heldUntilRead } from "./lock.js";
import { bundleHead } from "./format/bundle.js";
import { type Meter, callMeter, fetchMeter, pushMeter, readMeter, unmetered } from "./meter.js";
import { type ReceiveResult, receive, receiveBundle } from "./receive.js";
import { type Change, type CommitInfo, MAX_LOG, blobById, commitById, diff, hasFirstParent, log, treeById } from "./history.js";
import { MAX_REF_NAME, type RefChange, type RefMove, type RefResult, changesOf, checkMoves, isOid, moveRefs, overBytes } from "./refs.js";
import { type Hooks, type Limits, type Log, silent, unlimited } from "./seams.js";
import { MAX_HAVES, commonCommits } from "./select.js";
import { type SealOptions, seal } from "./seal.js";
import { type PackStream, type SendOptions, send } from "./send.js";
import type { Sql } from "./sql.js";
import {
  type Metrics, type Settings, clearAll, fullRef, initSettings, metricsOf, migrate, readSettings, setMeta,
} from "./storage.js";

export type GcOutcome = GcResult | { deferred: string };

// How long gc waits for the requests under way before it answers "deferred": well inside a host's
// action timeout (RivetKit's default is 60 s), so gc itself has the rest.
export const GC_WAIT_MS = 15_000;

// A fetch whose pack nobody reads for this long is aborted, so that its share doesn't keep gc waiting.
export const STREAM_IDLE_MS = 30_000;

export interface RepositoryOptions {
  log?: Log;
  hooks?: Hooks;
  limits?: Limits;
  admission?: Admission;
  /** How long a pack stream nobody reads holds its share of the lock: STREAM_IDLE_MS, unless a test shortens it. */
  streamIdleMs?: number;
}

/** ReadOnlyError once the repository was emptied (`clear`, a host's delete): every write checks it. */
async function checkNotDeleted(d: Db) {
  if ((await d.meta("emptied")) !== null) throw new ReadOnlyError("repository was deleted");
}

/** Where every write but a new repository's own (`init`, `seal`) begins: ReadOnlyError if it was emptied or is read-only. */
async function checkWritable(d: Db): Promise<Settings> {
  await checkNotDeleted(d);

  const s = await readSettings(d);

  if (s.readOnly) throw new ReadOnlyError();

  return s;
}

function checkRef(ref: string) {
  if (overBytes(ref, MAX_REF_NAME)) throw new InputError(`${ref.slice(0, 100)}…: a ref is at most ${MAX_REF_NAME} bytes`);
}

function checkPath(path: string) {
  if (overBytes(path, MAX_PATH)) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH} bytes`);
}

function checkOid(oid: string) {
  if (!isOid(oid)) throw new InputError(`not an object id: ${oid.slice(0, 100)}`);
}

/** Charges each of `oids` as an item and checks it is an id, before any is looked up. */
function checkOids(oids: string[], meter: Meter) {
  for (const oid of oids) {
    meter.charge("items", 1);
    checkOid(oid);
  }
}

/** `n` if it is a whole number from `min` to `max`; InputError otherwise (NaN, Infinity and 1e300 included). */
function wholeNumber(n: number, what: string, min: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new InputError(`${what} must be a whole number from ${min} to ${max}`);

  return n;
}

function branchRef(branch: string): string {
  const ref = fullRef(branch);

  if (!ref.startsWith("refs/heads/") || !validRefName(ref)) throw new InputError(`not a branch name: ${branch.slice(0, 100)}`);

  return ref;
}

export class Repository {
  readonly #sql: Sql;
  readonly #log: Log;
  readonly #hooks: Hooks;
  readonly limits: Limits;
  readonly admission: Admission | undefined;
  readonly #lock = new Lock();
  readonly #idleMs: number;

  constructor(sql: Sql, opts: RepositoryOptions = {}) {
    this.#sql = sql;
    this.#log = opts.log ?? silent;
    this.#idleMs = opts.streamIdleMs ?? STREAM_IDLE_MS;
    this.#hooks = opts.hooks ?? {};
    this.limits = opts.limits ?? unlimited;

    if (opts.admission) checkAdmissionLimits(this.limits);

    this.admission = opts.admission;
  }

  async #enter(kind: AdmissionKind, waitMs: number): Promise<Release> {
    if (!this.admission) return () => {};

    const release = await this.admission.enter(worstCase(kind, this.limits), waitMs);

    if (release === null) throw new BusyError();

    return release;
  }

  #admit<T>(kind: AdmissionKind, waitMs: number, fn: () => Promise<T>): Promise<T> {
    const admission = this.admission;

    if (!admission) return fn();

    return admission.enter(worstCase(kind, this.limits), waitMs).then((release) => {
      if (release === null) throw new BusyError();

      return fn().finally(release);
    });
  }

  async #shared<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.#lock.share();

    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Runs `fn` holding a share of the lock, on a Db that charges `meter`. */
  #request<T>(meter: Meter, fn: (d: Db) => Promise<T>): Promise<T> {
    return this.#shared(() => fn(new Db(this.#sql, meter)));
  }

  /** A Db for the store's own work and a host's settings: lookups and writes, none sized by a request. */
  #unmetered(): Db {
    return new Db(this.#sql, unmetered());
  }

  /** Runs `fn` holding the lock alone, however long it waits for it. */
  async #alone<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.#lock.alone();

    try {
      return await fn();
    } finally {
      release?.();
    }
  }

  /** Creates the tables. Safe to repeat; a host runs it on every start. */
  migrate(): Promise<void> {
    return this.#shared(() => migrate(this.#unmetered()));
  }

  /**
   * Creates the tables and sets a new repository's settings. Safe to repeat: settings already there
   * stay. A new HEAD must name a branch. A copy may inherit any valid ref from its source's settings.
   */
  async init(opts: { defaultBranch: string; readOnly?: boolean; inheritedDefault?: boolean }): Promise<void> {
    if (opts.inheritedDefault === true) {
      if (!validRefName(fullRef(opts.defaultBranch))) throw new InputError("invalid inherited HEAD");
    } else {
      branchRef(opts.defaultBranch);
    }

    return this.#shared(async () => {
      const d = this.#unmetered();

      await migrate(d);
      await checkNotDeleted(d);
      await initSettings(d, { defaultBranch: opts.defaultBranch, readOnly: opts.readOnly ?? false });
    });
  }

  settings(): Promise<Settings> {
    return this.#shared(() => readSettings(this.#unmetered()));
  }

  /** Every ref, read a page at a time. gitHttp passes its request's meter; a host leaves it out. */
  refs(meter: Meter = callMeter()): Promise<Map<string, string>> {
    return this.#request(meter, (d) => d.refs());
  }

  /** A commit id for a branch, a full ref name, HEAD or a commit id; null if there is none. */
  async resolve(ref: string): Promise<string | null> {
    checkRef(ref);

    return this.#request(callMeter(), (d) => resolve(d, ref));
  }

  /**
   * Moves refs in one transaction, each only if it is where the caller expects and its target is
   * a whole graph. Each move lands or is refused on its own (`results`), not all or none. At most
   * as many moves as a push's ref updates may carry (`checkMoves`).
   */
  async updateRefs(moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }> {
    checkMoves(moves, this.limits.maxRefBytes);

    return this.#admit("updateRefs", this.admission?.requestWaitMs ?? 0, () => this.#request(callMeter(), async (d) => {
      const results = await d.transaction(async (tx) => {
        await checkWritable(tx);

        return moveRefs(tx, moves);
      });

      return { results, moved: changesOf(results) };
    }));
  }

  /** A new repository's last write (seal.ts). Holds the lock alone, since it may run a gc. */
  seal(opts: SealOptions): Promise<void> {
    const run = () => this.#alone(async () => {
      await checkNotDeleted(this.#unmetered());
      await seal(this.#sql, opts, this.#log);
    });

    return opts.defaultBranchOnly ? this.#admit("gc", this.admission?.cloneWaitMs ?? 0, run) : run();
  }

  /**
   * The file at `path` on `ref`; null if there is none (or it is a directory or submodule).
   * LimitError for one over READ_BYTES, as readBlob: refused from its stored size.
   */
  async read(ref: string, path: string): Promise<Uint8Array | null> {
    checkRef(ref);
    checkPath(path);

    return this.#request(readMeter(), (d) => readFile(d, ref, path));
  }

  async stat(ref: string, path: string): Promise<PathStat | null> {
    checkRef(ref);
    checkPath(path);

    return this.#request(callMeter(), (d) => statPath(d, ref, path));
  }

  /** The entries of the directory at `path` ("" is the root). */
  async list(ref: string, path: string): Promise<TreeEntry[]> {
    checkRef(ref);
    checkPath(path);

    return this.#request(callMeter(), (d) => listDir(d, ref, path));
  }

  /** Lists all file paths below a directory in one request. */
  filePaths(ref: string, dir = ""): Promise<string[]> {
    checkRef(ref);
    checkPath(dir);

    return this.#request(callMeter(), (d) => filePaths(d, ref, dir));
  }

  /** Commits `changes` on top of the branch, moving it only if it is still where it was read. */
  async commit(c: CommitInput): Promise<{ commit: string; moved: RefChange }> {
    if (c.branch !== undefined) checkRef(c.branch);

    checkCommit(c, this.limits);

    return this.#admit("commit", this.admission?.requestWaitMs ?? 0, () => this.#request(callMeter(), async (d) => {
      const { defaultBranch } = await checkWritable(d);

      if (c.branch === undefined && !fullRef(defaultBranch).startsWith("refs/heads/")) {
        throw new InputError("HEAD does not name a branch; specify a branch to commit to");
      }

      const branch = branchRef(c.branch ?? defaultBranch);

      const written = await d.transaction((tx) => writeCommit(tx, branch, c, this.limits.maxFileBytes));

      if ("refused" in written) throw new InputError(written.refused);

      return written;
    }));
  }

  /** Commits from `ref` back along first parents, newest first. */
  async log(ref: string, opts: { limit?: number; offset?: number } = {}): Promise<CommitInfo[]> {
    checkRef(ref);

    const limit = wholeNumber(opts.limit ?? 20, "limit", 1, MAX_LOG);
    const skip = wholeNumber(opts.offset ?? 0, "offset", 0, Number.MAX_SAFE_INTEGER);

    return this.#request(callMeter(), (d) => log(d, ref, limit, skip));
  }

  /** Whether `oid` is among the newest `limit` commits on the first-parent chain of `ref`. */
  hasFirstParent(ref: string, oid: string, limit: number): Promise<boolean> {
    checkRef(ref);
    wholeNumber(limit, "limit", 1, Number.MAX_SAFE_INTEGER);

    if (!isOid(oid)) return Promise.resolve(false);

    return this.#request(callMeter(), (d) => hasFirstParent(d, ref, oid, limit));
  }

  /** The paths that differ between two commits (or refs), sorted. */
  async diff(from: string, to: string): Promise<Change[]> {
    checkRef(from);
    checkRef(to);

    return this.#request(callMeter(), (d) => diff(d, from, to));
  }

  /** The commit `oid`; null unless a ref has reached a commit of that id. readTree and readBlob likewise. */
  async readCommit(oid: string): Promise<CommitInfo | null> {
    checkOid(oid);

    return this.#request(readMeter(), (d) => commitById(d, oid));
  }

  async readTree(oid: string): Promise<TreeEntry[] | null> {
    checkOid(oid);

    return this.#request(readMeter(), (d) => treeById(d, oid));
  }

  /** LimitError for a blob over READ_BYTES, refused from its stored size before it is inflated. */
  async readBlob(oid: string): Promise<Uint8Array | null> {
    checkOid(oid);

    return this.#request(readMeter(), (d) => blobById(d, oid));
  }

  /** The type of the object `oid`; null unless a ref has reached it, as the reads by id. */
  async typeOf(oid: string): Promise<ObjectType | null> {
    checkOid(oid);

    return this.#request(callMeter(), (d) => d.publishedType(oid));
  }

  /** What an annotated tag points at through any tags of tags, as git peels it; null if `oid` isn't a tag. */
  async peel(oid: string, meter: Meter = callMeter()): Promise<string | null> {
    checkOid(oid);

    return this.#request(meter, (d) => peel(d, oid));
  }

  /** Peels annotated tags in one shared request. */
  peelMany(oids: string[], meter: Meter): Promise<Map<string, string>> {
    for (const oid of oids) checkOid(oid);

    return this.#request(meter, (d) => peelMany(d, oids));
  }

  /** Of the commits a fetching client says it has (the first MAX_HAVES distinct ones), those a ref here reaches. */
  async have(oids: string[], meter: Meter = fetchMeter()): Promise<string[]> {
    const asked = new Set<string>();

    for (const oid of oids) {
      if (asked.size === MAX_HAVES) break;

      checkOids([oid], meter);
      asked.add(oid);
    }

    return this.#request(meter, (d) => commonCommits(d, [...asked]));
  }

  /**
   * A pack of what `want` reaches beyond `common` (commits the client has, from `have`); InputError
   * for a want no ref reaches. The share of the lock is held until the pack is read to its end,
   * fails, is returned, or goes unread for STREAM_IDLE_MS, so gc can't delete an object it sends.
   */
  async send(want: string[], common: string[], opts: SendOptions, meter: Meter = fetchMeter(), admitted?: Release): Promise<PackStream> {
    if (!this.admission && !admitted) {
      checkOids(want, meter);
      checkOids(common, meter);

      const release = await this.#lock.share();

      try {
        const pack = await send(new Db(this.#sql, meter), this.#log, want, common, opts);

        return { ...pack, chunks: heldUntilRead(pack.chunks, release, this.#idleMs) };
      } catch (e) {
        release();
        throw e;
      }
    }

    let admit = admitted;

    try {
      checkOids(want, meter);
      checkOids(common, meter);
      admit ??= await this.#enter("fetch", this.admission?.requestWaitMs ?? 0);

      const release = await this.#lock.share();

      try {
        const pack = await send(new Db(this.#sql, meter), this.#log, want, common, opts);
        const free = admit;

        return { ...pack, chunks: heldUntilRead(pack.chunks, () => { release(); free(); }, this.#idleMs) };
      } catch (e) {
        release();
        throw e;
      }
    } catch (e) {
      admit?.();
      throw e;
    }
  }

  /**
   * Everything the refs reach, as a git bundle (format/bundle.ts): the refs, then one pack made by
   * `send`. What a fork past the host's depth clones. Its share is held as `send`'s is.
   */
  async bundle(admitted?: Release): Promise<AsyncGenerator<Buffer>> {
    if (!this.admission && !admitted) {
      const release = await this.#lock.share();

      try {
        const d = new Db(this.#sql, fetchMeter());
        const refs = await d.refs();
        const head = bundleHead(refs);
        const pack = await send(d, this.#log, [...new Set(refs.values())], [], { ofs: true, thin: false });

        return heldUntilRead(withHead(head, pack.chunks), release, this.#idleMs);
      } catch (e) {
        release();
        throw e;
      }
    }

    let admit = admitted;

    try {
      admit ??= await this.#enter("fetch", this.admission?.cloneWaitMs ?? 0);

      const release = await this.#lock.share();

      try {
        const d = new Db(this.#sql, fetchMeter());
        const refs = await d.refs();
        const head = bundleHead(refs);
        const pack = await send(d, this.#log, [...new Set(refs.values())], [], { ofs: true, thin: false });
        const free = admit;

        return heldUntilRead(withHead(head, pack.chunks), () => { release(); free(); }, this.#idleMs);
      } catch (e) {
        release();
        throw e;
      }
    } catch (e) {
      admit?.();
      throw e;
    }
  }

  /** Fills this new, empty repository with another's `bundle`, as a push does (receive.ts). Over the clone cap (a push's limit): LimitError, and nothing is stored. */
  unbundle(bundle: AsyncIterable<Uint8Array>, admitted?: Release): Promise<RefChange[]> {
    const run = () => this.#request(pushMeter(), async (d) => {
      await checkWritable(d);

      return receiveBundle(d, { log: this.#log, hooks: this.#hooks, limits: this.limits }, bundle);
    });

    if (admitted) return run().finally(admitted);

    return this.#admit("push", this.admission?.cloneWaitMs ?? 0, run);
  }

  /** A push: stores the pack, then moves the refs (receive.ts). */
  async receive(pack: Buffer, moves: RefMove[], meter: Meter = pushMeter()): Promise<ReceiveResult> {
    checkMoves(moves, this.limits.maxRefBytes);

    return this.#request(meter, async (d) => {
      await checkWritable(d);

      return receive(d, { log: this.#log, hooks: this.#hooks, limits: this.limits }, pack, moves);
    });
  }

  /**
   * Whether objects no ref reaches may be stored: a ref moved off its history (the durable
   * "gcNeeded" mark), or something is in quarantine (a refused or killed push, a gc stopped
   * half-way). True until a gc completes. Hosts ask on start and after writes, and schedule a gc.
   */
  needsGc(): Promise<boolean> {
    return this.#shared(async () =>
      (await this.#unmetered().meta("gcNeeded")) !== null || (await this.#sql.execute("SELECT 1 FROM quarantine LIMIT 1")).length > 0);
  }

  /**
   * Deletes the objects no ref reaches (gc.ts), holding the lock alone: it waits for the requests
   * under way, and requests that come after wait for it. "Deferred" if the wait passes GC_WAIT_MS.
   */
  async gc(): Promise<GcOutcome> {
    if (!this.admission) {
      const release = await this.#lock.alone(GC_WAIT_MS);

      if (release === null) return { deferred: "requests under way" };

      try {
        return await collectGarbage(this.#sql, this.#log);
      } finally {
        release();
      }
    }

    const admit = await this.admission.enter(worstCase("gc", this.limits), this.admission.gcWaitMs);

    if (admit === null) return { deferred: "memory budget" };

    try {
      const release = await this.#lock.alone(GC_WAIT_MS);

      if (release === null) return { deferred: "requests under way" };

      try {
        return await collectGarbage(this.#sql, this.#log);
      } finally {
        release();
      }
    } finally {
      admit();
    }
  }

  /**
   * Empties the database, for a host that can't destroy one, and marks it emptied so every later
   * write is refused (`checkNotDeleted`). Holds the lock alone, so a request under way finishes first.
   */
  clear(): Promise<void> {
    return this.#alone(() => clearAll(this.#unmetered(), (tx) => setMeta(tx, "emptied", "1")));
  }

  metrics(): Promise<Metrics> {
    return this.#shared(() => metricsOf(this.#sql));
  }
}

/** `head`, then `rest`, which is ended however this one ends: returned before it reaches `rest` too. */
function withHead(head: Buffer, rest: AsyncGenerator<Buffer>): AsyncGenerator<Buffer> {
  return endsOnReturn(
    async function* () {
      yield head;
      yield* rest;
    },
    async () => void (await rest.return(undefined)),
  );
}
