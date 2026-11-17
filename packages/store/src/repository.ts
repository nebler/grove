// A versioned, forkable file store in one SQL database: git's objects and refs, files and
// history over them, packs in and out. One Repository per database at a time, kept for the
// database's life (an actor's, a Durable Object's): its lock (lock.ts) is what keeps gc apart
// from every request, so every public method takes it, and none calls another.
//
// Every method whose work untrusted input sizes takes the request's Budget (budget.ts), which the
// host makes at its door, one a request: `callBudget`, `fetchBudget` or `pushBudget`.
import type { Budget } from "./budget.js";
import { type Cursor, copyCursor, copyUnderWay, exportPage, importPage } from "./copy.js";
import { type CommitInput, checkCommit, writeCommit } from "./commit.js";
import { InputError, ReadOnlyError } from "./errors.js";
import { type PathStat, listDir, peel, readFile, resolve, statPath } from "./files.js";
import type { TreeEntry } from "./format/objects.js";
import { type GcResult, collectGarbage } from "./gc.js";
import { Lock, heldUntilRead } from "./lock.js";
import { type ReceiveResult, receive } from "./receive.js";
import { type Change, type CommitInfo, blobById, commitById, diff, log, treeById } from "./history.js";
import { type SealOptions, retireFences, seal } from "./lifecycle.js";
import { type RefChange, type RefMove, type RefResult, changesOf, chargeMoves, moveRefs } from "./refs.js";
import { type Hooks, type Limits, type Log, silent, unlimited } from "./seams.js";
import { commonCommits } from "./negotiation.js";
import { type PackStream, type SendOptions, send } from "./send.js";
import type { Sql } from "./sql.js";
import {
  type Metrics, type Settings, clearAll, fullRef, getMeta, initSettings, metricsOf, migrate, readRefs, readSettings, writeSettings,
} from "./storage.js";

export type GcOutcome = GcResult | { deferred: string };

// How long gc waits for the requests under way before it answers "deferred": well inside a host's
// action timeout (RivetKit's default is 60 s), leaving the rest for gc itself.
const GC_WAIT_MS = 15_000;

// A fetch whose pack nobody reads for this long is aborted, so it frees its share.
const STREAM_IDLE_MS = 30_000;

export interface RepositoryOptions {
  log?: Log;
  hooks?: Hooks;
  limits?: Limits;
}

/** The settings, or ReadOnlyError. */
async function writable(d: Sql): Promise<Settings> {
  const s = await readSettings(d);

  if (s.readOnly) throw new ReadOnlyError();

  return s;
}

export class Repository {
  readonly #sql: Sql;
  readonly #log: Log;
  readonly #hooks: Hooks;
  readonly limits: Limits;
  readonly #lock = new Lock();

  constructor(sql: Sql, opts: RepositoryOptions = {}) {
    this.#sql = sql;
    this.#log = opts.log ?? silent;
    this.#hooks = opts.hooks ?? {};
    this.limits = opts.limits ?? unlimited;
  }

  /** Runs `fn` holding a share of the lock. */
  async #shared<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.#lock.share();

    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Runs `fn` holding the lock alone, however long that takes to get. */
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
    return this.#shared(() => migrate(this.#sql));
  }

  /** Creates the tables and sets a new repository's settings. Safe to repeat: settings already there stay. */
  init(opts: { defaultBranch: string; readOnly?: boolean }): Promise<void> {
    return this.#shared(async () => {
      await migrate(this.#sql);
      await initSettings(this.#sql, { defaultBranch: opts.defaultBranch, readOnly: opts.readOnly ?? false });
    });
  }

  settings(): Promise<Settings> {
    return this.#shared(() => readSettings(this.#sql));
  }

  /** Every ref, read a page at a time and charged to the budget's `refs`. */
  refs(budget: Budget): Promise<Map<string, string>> {
    return this.#shared(() => readRefs(this.#sql, budget));
  }

  /** A commit id for a branch, a full ref name, HEAD or a commit id; null if there is none. */
  resolve(ref: string, budget: Budget): Promise<string | null> {
    return this.#shared(() => resolve(this.#sql, ref, budget));
  }

  /**
   * Moves refs in one transaction, each only if it is where the caller expects and its target is
   * a whole graph; each move succeeds or is refused on its own (see `results`), not all or none.
   * Every move is charged to the budget before any is looked at.
   */
  updateRefs(moves: RefMove[], budget: Budget): Promise<{ results: RefResult[]; moved: RefChange[] }> {
    return this.#shared(async () => {
      chargeMoves(moves, budget);

      const results = await this.#sql.transaction(async (tx) => {
        await writable(tx);

        return moveRefs(tx, moves, budget);
      });

      return { results, moved: changesOf(results) };
    });
  }

  /**
   * The last writes of making this repository, by the runner holding `fence` (lifecycle.ts): its
   * settings, only its default branch if asked (what only the others reached deleted), and
   * `fence` retired. FencedError if a later runner's write landed first. Holds the lock alone,
   * for the gc it may run.
   */
  seal(opts: SealOptions, fence: number): Promise<void> {
    return this.#alone(() => seal(this.#sql, opts, fence, this.#log));
  }

  /** The file at `path` on `ref`; null if there is none (or it is a directory or submodule). */
  read(ref: string, path: string, budget: Budget): Promise<Uint8Array | null> {
    return this.#shared(() => readFile(this.#sql, ref, path, budget));
  }

  stat(ref: string, path: string, budget: Budget): Promise<PathStat | null> {
    return this.#shared(() => statPath(this.#sql, ref, path, budget));
  }

  /** The entries of the directory at `path` ("" is the root). */
  list(ref: string, path: string, budget: Budget): Promise<TreeEntry[]> {
    return this.#shared(() => listDir(this.#sql, ref, path, budget));
  }

  /** Commits `changes` on top of the branch, moving it only if it is still where it was read. */
  commit(c: CommitInput, budget: Budget): Promise<{ commit: string; moved: RefChange }> {
    return this.#shared(async () => {
      const { defaultBranch } = await writable(this.#sql);
      const branch = fullRef(c.branch ?? defaultBranch);

      checkCommit(c, branch, this.limits, budget);

      const written = await this.#sql.transaction((tx) => writeCommit(tx, branch, c, this.limits.maxFileBytes, budget));

      if ("refused" in written) throw new InputError(written.refused);

      return written;
    });
  }

  /** Commits from `ref` back along first parents, newest first. */
  log(ref: string, opts: { limit?: number; offset?: number }, budget: Budget): Promise<CommitInfo[]> {
    return this.#shared(() => log(this.#sql, ref, opts, budget));
  }

  /** The paths that differ between two commits (or refs), sorted. */
  diff(from: string, to: string, budget: Budget): Promise<Change[]> {
    return this.#shared(() => diff(this.#sql, from, to, budget));
  }

  /** The commit, tree or blob `oid`; null if there is none of that type a ref has reached. */
  readCommit(oid: string, budget: Budget): Promise<CommitInfo | null> {
    return this.#shared(() => commitById(this.#sql, oid, budget));
  }

  readTree(oid: string, budget: Budget): Promise<TreeEntry[] | null> {
    return this.#shared(() => treeById(this.#sql, oid, budget));
  }

  readBlob(oid: string, budget: Budget): Promise<Uint8Array | null> {
    return this.#shared(() => blobById(this.#sql, oid, budget));
  }

  /** What an annotated tag points at through any tags of tags, as git peels; null if `oid` isn't a tag. */
  peel(oid: string, budget: Budget): Promise<string | null> {
    return this.#shared(() => peel(this.#sql, oid, budget));
  }

  /** Of the commits a fetching client says it has (the first MAX_HAVES), the ones a ref here reaches. */
  have(oids: string[], budget: Budget): Promise<string[]> {
    return this.#shared(() => commonCommits(this.#sql, oids, budget));
  }

  /**
   * A pack of what `want` reaches beyond `common` (objects the client has, from `have`); InputError
   * for a want no ref reaches. Its share is held until the pack is read to its end, fails, is
   * returned, or goes unread for STREAM_IDLE_MS: gc can't take an object from under it.
   */
  async send(want: string[], common: string[], opts: SendOptions, budget: Budget): Promise<PackStream> {
    const release = await this.#lock.share();

    try {
      const pack = await send(this.#sql, this.#log, want, common, opts, budget);

      return { ...pack, chunks: heldUntilRead(pack.chunks, release, STREAM_IDLE_MS) };
    } catch (e) {
      release();
      throw e;
    }
  }

  /** Stores a pushed pack, then moves the refs. */
  receive(pack: Buffer, moves: RefMove[], budget: Budget): Promise<ReceiveResult> {
    return this.#shared(async () => {
      await writable(this.#sql);

      return receive(this.#sql, { log: this.#log, hooks: this.#hooks, limits: this.limits }, pack, moves, budget);
    });
  }

  /**
   * True while objects no ref reaches may be stored, until a gc completes: a ref moved off its
   * history (a durable mark), or anything left in quarantine (a refused or killed push, a
   * fork's dropped branches, a gc stopped half-way). Hosts ask on start and after writes, and
   * schedule gc.
   */
  needsGc(): Promise<boolean> {
    return this.#shared(async () =>
      (await getMeta(this.#sql, "gcNeeded")) !== null || (await this.#sql.execute("SELECT 1 FROM quarantine LIMIT 1")).length > 0);
  }

  /**
   * Deletes objects no ref reaches, holding the lock alone: it waits for the requests under way,
   * and those that come after wait for it. Deferred if they take longer than GC_WAIT_MS, or a
   * copy into this repository is under way (its objects have no ref until its last page).
   */
  async gc(): Promise<GcOutcome> {
    const release = await this.#lock.alone(GC_WAIT_MS);

    if (release === null) return { deferred: "requests under way" };

    try {
      if (await copyUnderWay(this.#sql)) return { deferred: "a copy is under way" };

      return await collectGarbage(this.#sql, this.#log);
    } finally {
      release();
    }
  }

  /** One page of this repository for a copy of it (see `copyFrom`). */
  exportPage(cursor: Cursor): Promise<Buffer> {
    return this.#shared(() => exportPage(this.#sql, cursor));
  }

  /**
   * Starts making this repository a copy of `source` (a name, kept as `copiedFrom`) or resumes it,
   * by the runner holding `fence`: the cursor to export next, or null when done.
   */
  copyFrom(source: string, fence: number): Promise<Cursor | null> {
    return this.#shared(() => copyCursor(this.#sql, source, fence));
  }

  /** Imports a page `exportPage` made, by the runner holding `fence`; returns the next cursor, or null when the copy is complete. */
  importPage(page: Buffer, fence: number, budget: Budget): Promise<Cursor | null> {
    return this.#shared(() => importPage(this.#sql, page, fence, this.limits.maxFileBytes, budget));
  }

  /** What `copyFrom` recorded once a copy completed. */
  copiedFrom(): Promise<string | null> {
    return this.#shared(() => getMeta(this.#sql, "copiedFrom"));
  }

  /**
   * Empties the database, for a host that can't destroy one: read-only from now on, so no
   * lifecycle write lands. Holds the lock alone, so a fetch under way finishes first.
   */
  clear(): Promise<void> {
    return this.#alone(() => clearAll(this.#sql, async (tx) => {
      await retireFences(tx);
      await writeSettings(tx, { readOnly: true });
    }));
  }

  metrics(): Promise<Metrics> {
    return this.#shared(() => metricsOf(this.#sql));
  }
}
