// A versioned, forkable file store in one SQL database: git's objects and refs, files and
// history over them, packs in and out. One Repository per database, kept for the database's life
// (an actor's, a Durable Object's): it counts the pushes under way, so gc waits for them.
//
// Every method whose work untrusted input sizes takes the request's Budget (budget.ts), which the
// host makes at its door, one a request: `callBudget`, `fetchBudget` or `pushBudget`.
import type { Budget } from "./budget.js";
import { type Cursor, copyCursor, copyUnderWay, exportPage, importPage } from "./copy.js";
import { type CommitInput, checkCommit, writeCommit } from "./commit.js";
import { InputError, ReadOnlyError } from "./errors.js";
import { type PathStat, listDir, peel, readFile, resolve, statPath, steady } from "./files.js";
import type { TreeEntry } from "./format/objects.js";
import { GcRaced, type GcResult, collectGarbage } from "./gc.js";
import { Pushes, type ReceiveResult, receive, settlePushes } from "./receive.js";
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

export interface RepositoryOptions {
  log?: Log;
  hooks?: Hooks;
  limits?: Limits;
}

/** The settings, or ReadOnlyError. Read again in the transaction that writes: `clear` may land between. */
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
  readonly #pushes = new Pushes();

  constructor(sql: Sql, opts: RepositoryOptions = {}) {
    this.#sql = sql;
    this.#log = opts.log ?? silent;
    this.#hooks = opts.hooks ?? {};
    this.limits = opts.limits ?? unlimited;
  }

  /** Creates the tables. Safe to repeat; a host runs it on every start. */
  async migrate(): Promise<void> {
    await migrate(this.#sql);
  }

  /** Creates the tables and sets a new repository's settings. Safe to repeat: settings already there stay. */
  async init(opts: { defaultBranch: string; readOnly?: boolean }): Promise<void> {
    await migrate(this.#sql);
    await initSettings(this.#sql, { defaultBranch: opts.defaultBranch, readOnly: opts.readOnly ?? false });
  }

  settings(): Promise<Settings> {
    return readSettings(this.#sql);
  }

  /** Every ref, read a page at a time and charged to the budget's `refs`. */
  refs(budget: Budget): Promise<Map<string, string>> {
    return readRefs(this.#sql, budget);
  }

  /** A commit id for a branch, a full ref name, HEAD or a commit id; null if there is none. */
  resolve(ref: string, budget: Budget): Promise<string | null> {
    return resolve(this.#sql, ref, budget);
  }

  /**
   * Moves refs in one transaction, each only if it is where the caller expects and its target is
   * a whole graph; each move succeeds or is refused on its own (see `results`), not all or none.
   * Every move is charged to the budget before any is looked at.
   */
  async updateRefs(moves: RefMove[], budget: Budget): Promise<{ results: RefResult[]; moved: RefChange[] }> {
    chargeMoves(moves, budget);

    const results = await this.#sql.transaction(async (tx) => {
      await writable(tx);

      return moveRefs(tx, moves, budget);
    });

    return { results, moved: changesOf(results) };
  }

  /**
   * The last writes of making this repository, by the runner holding `fence` (lifecycle.ts): its
   * settings, only its default branch if asked (what only the others reached deleted), and
   * `fence` retired. FencedError if a later runner's write landed first.
   */
  seal(opts: SealOptions, fence: number): Promise<void> {
    return seal(this.#sql, opts, fence, this.#log);
  }

  /** The file at `path` on `ref`; null if there is none (or it is a directory or submodule). */
  read(ref: string, path: string, budget: Budget): Promise<Uint8Array | null> {
    return steady(this.#sql, () => readFile(this.#sql, ref, path, budget));
  }

  stat(ref: string, path: string, budget: Budget): Promise<PathStat | null> {
    return steady(this.#sql, () => statPath(this.#sql, ref, path, budget));
  }

  /** The entries of the directory at `path` ("" is the root). */
  list(ref: string, path: string, budget: Budget): Promise<TreeEntry[]> {
    return steady(this.#sql, () => listDir(this.#sql, ref, path, budget));
  }

  /** Commits `changes` on top of the branch, moving it only if it is still where it was read. */
  async commit(c: CommitInput, budget: Budget): Promise<{ commit: string; moved: RefChange }> {
    const { defaultBranch } = await writable(this.#sql);
    const branch = fullRef(c.branch ?? defaultBranch);

    checkCommit(c, branch, this.limits, budget);

    const written = await this.#sql.transaction(async (tx) => {
      await writable(tx);

      return writeCommit(tx, branch, c, this.limits.maxFileBytes, budget);
    });

    if ("refused" in written) throw new InputError(written.refused);

    return written;
  }

  /** Commits from `ref` back along first parents, newest first. */
  log(ref: string, opts: { limit?: number; offset?: number }, budget: Budget): Promise<CommitInfo[]> {
    return steady(this.#sql, () => log(this.#sql, ref, opts, budget));
  }

  /** The paths that differ between two commits (or refs), sorted. */
  diff(from: string, to: string, budget: Budget): Promise<Change[]> {
    return steady(this.#sql, () => diff(this.#sql, from, to, budget));
  }

  /** The commit, tree or blob `oid`; null if there is none of that type a ref has reached. */
  readCommit(oid: string, budget: Budget): Promise<CommitInfo | null> {
    return steady(this.#sql, () => commitById(this.#sql, oid, budget));
  }

  readTree(oid: string, budget: Budget): Promise<TreeEntry[] | null> {
    return steady(this.#sql, () => treeById(this.#sql, oid, budget));
  }

  readBlob(oid: string, budget: Budget): Promise<Uint8Array | null> {
    return blobById(this.#sql, oid, budget);
  }

  /** What an annotated tag points at through any tags of tags, as git peels; null if `oid` isn't a tag. */
  peel(oid: string, budget: Budget): Promise<string | null> {
    return peel(this.#sql, oid, budget);
  }

  /** Of the commits a fetching client says it has (the first MAX_HAVES), the ones a ref here reaches. */
  have(oids: string[], budget: Budget): Promise<string[]> {
    return commonCommits(this.#sql, oids, budget);
  }

  /** A pack of what `want` reaches beyond `common` (objects the client has, from `have`); InputError for a want no ref reaches. */
  send(want: string[], common: string[], opts: SendOptions, budget: Budget): Promise<PackStream> {
    return send(this.#sql, this.#log, want, common, opts, budget);
  }

  /** Stores a pushed pack, then moves the refs, with a `pushStarted` mark on disk while it runs (receive.ts's Pushes). */
  async receive(pack: Buffer, moves: RefMove[], budget: Budget): Promise<ReceiveResult> {
    await writable(this.#sql);

    return this.#pushes.run(this.#sql, this.#log, () =>
      receive(this.#sql, { log: this.#log, hooks: this.#hooks, limits: this.limits }, pack, moves, budget));
  }

  /**
   * True while objects no ref reaches may be stored (a refused, failed or killed push, a ref moved
   * off its history, a fork's dropped branches), until a gc completes. Hosts ask on start and after writes, and
   * schedule gc. Safe to repeat: it reads durable marks, turning a dead push's into gc's first.
   */
  async needsGc(): Promise<boolean> {
    if (this.#pushes.idle() && (await getMeta(this.#sql, "pushStarted")) !== null) await settlePushes(this.#sql, () => this.#pushes.idle());

    return (await getMeta(this.#sql, "gcNeeded")) !== null;
  }

  /** Why gc must wait: a push or a copy under way (a copy's objects have no ref until its last page lands them). */
  async #busy(d: Sql): Promise<string | null> {
    if (!this.#pushes.idle()) return "a push is under way";

    return (await copyUnderWay(d)) ? "a copy is under way" : null;
  }

  /** Deletes objects no ref or pin reaches. Gives up if a push or copy is under way, or a ref moved or a read began while it marked. */
  async gc(): Promise<GcOutcome> {
    const busy = await this.#busy(this.#sql);

    if (busy !== null) return { deferred: busy };

    try {
      return await collectGarbage(this.#sql, { log: this.#log, busy: (tx) => this.#busy(tx) });
    } catch (e) {
      if (e instanceof GcRaced) return { deferred: e.message };

      throw e;
    }
  }

  /** One page of this repository for a copy of it (see `copyFrom`). */
  exportPage(cursor: Cursor): Promise<Buffer> {
    return exportPage(this.#sql, cursor);
  }

  /**
   * Starts making this repository a copy of `source` (a name, kept as `copiedFrom`) or resumes it,
   * by the runner holding `fence`: the cursor to export next, or null when done.
   */
  copyFrom(source: string, fence: number): Promise<Cursor | null> {
    return copyCursor(this.#sql, source, fence);
  }

  /** Imports a page `exportPage` made, by the runner holding `fence`; returns the next cursor, or null when the copy is complete. */
  importPage(page: Buffer, fence: number, budget: Budget): Promise<Cursor | null> {
    return importPage(this.#sql, page, fence, this.limits.maxFileBytes, budget);
  }

  /** What `copyFrom` recorded once a copy completed. */
  copiedFrom(): Promise<string | null> {
    return getMeta(this.#sql, "copiedFrom");
  }

  /**
   * Empties the database, for a host that can't destroy one: read-only from now on, so a push
   * under way lands no ref, and no lifecycle write lands either.
   */
  clear(): Promise<void> {
    return clearAll(this.#sql, async (tx) => {
      await retireFences(tx);
      await writeSettings(tx, { readOnly: true });
    });
  }

  metrics(): Promise<Metrics> {
    return metricsOf(this.#sql);
  }
}
