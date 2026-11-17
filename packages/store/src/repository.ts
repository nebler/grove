// A versioned, forkable file store in one SQL database: git's objects and refs, files and
// history over them, packs in and out. One Repository per database, kept for the database's life
// (an actor's, a Durable Object's): it counts the pushes under way, so gc waits for them.
import { type Budget, callBudget, fetchBudget, pushBudget } from "./budget.js";
import { type Cursor, copyCursor, copyUnderWay, exportPage, importPage } from "./copy.js";
import { type CommitInput, checkCommit, writeCommit } from "./commit.js";
import { InputError, ReadOnlyError } from "./errors.js";
import { type PathStat, listDir, peel, readCommitObject, readFile, resolve, statPath } from "./files.js";
import { type TreeEntry, parseTree } from "./format/objects.js";
import { GcRaced, type GcResult, collectGarbage } from "./gc.js";
import { type ReceiveResult, receive, settlePushes } from "./receive.js";
import { type Change, type CommitInfo, commitInfo, diff, log, readObject } from "./history.js";
import { type SealOptions, retireFences, seal } from "./lifecycle.js";
import { type RefChange, type RefMove, type RefResult, changesOf, moveRefs } from "./refs.js";
import { type Hooks, type Limits, type Log, silent, unlimited } from "./seams.js";
import { commonCommits } from "./negotiation.js";
import { type PackStream, type SendOptions, send } from "./send.js";
import type { Sql } from "./sql.js";
import {
  type Metrics, type Settings, clearAll, fullRef, getMeta, getRefs, initSettings, metricsOf, migrate, readSettings, setMeta, writeSettings,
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
  // Pushes under way in this process (a crash ends them all). gc deletes nothing while one is,
  // or it could refuse the push by deleting its objects first (gc.ts).
  #pushing = 0;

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

  refs(): Promise<Map<string, string>> {
    return getRefs(this.#sql);
  }

  /** A budget for one call from this repository's limits (budget.ts). */
  #call(): Budget {
    return callBudget(this.limits);
  }

  /** A commit id for a branch, a full ref name, HEAD or a commit id; null if there is none. */
  resolve(ref: string): Promise<string | null> {
    return resolve(this.#sql, ref, this.#call());
  }

  /**
   * Moves refs in one transaction, each only if it is where the caller expects and its target is
   * a whole graph; each move succeeds or is refused on its own (see `results`), not all or none.
   */
  async updateRefs(moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }> {
    const budget = this.#call();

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
  read(ref: string, path: string): Promise<Uint8Array | null> {
    return readFile(this.#sql, ref, path, this.#call());
  }

  stat(ref: string, path: string): Promise<PathStat | null> {
    return statPath(this.#sql, ref, path, this.#call());
  }

  /** The entries of the directory at `path` ("" or left out: the root). */
  list(ref: string, path = ""): Promise<TreeEntry[]> {
    return listDir(this.#sql, ref, path, this.#call());
  }

  /** Commits `changes` on top of the branch, moving it only if it is still where it was read. */
  async commit(c: CommitInput): Promise<{ commit: string; moved: RefChange }> {
    const { defaultBranch } = await writable(this.#sql);
    const branch = fullRef(c.branch ?? defaultBranch);
    const budget = this.#call();

    checkCommit(c, branch, this.limits, budget);

    const written = await this.#sql.transaction(async (tx) => {
      await writable(tx);

      return writeCommit(tx, branch, c, budget);
    });

    if ("refused" in written) throw new InputError(written.refused);

    return written;
  }

  /** Commits from `ref` back along first parents, newest first. */
  log(ref: string, opts: { limit?: number; offset?: number } = {}): Promise<CommitInfo[]> {
    return log(this.#sql, ref, opts, this.#call());
  }

  /** The paths that differ between two commits (or refs), sorted. */
  diff(from: string, to: string): Promise<Change[]> {
    return diff(this.#sql, from, to, this.#call());
  }

  /** The commit `oid`; null if there is none a ref has reached. */
  async readCommit(oid: string): Promise<CommitInfo | null> {
    const budget = this.#call();
    const c = (await resolve(this.#sql, oid, budget)) === oid ? await readCommitObject(this.#sql, oid, budget) : null;

    return c ? commitInfo(oid, c) : null;
  }

  async readTree(oid: string): Promise<TreeEntry[] | null> {
    const t = await readObject(this.#sql, oid, "tree", this.#call());

    return t ? parseTree(t) : null;
  }

  readBlob(oid: string): Promise<Uint8Array | null> {
    return readObject(this.#sql, oid, "blob", this.#call());
  }

  /** What an annotated tag points at through any tags of tags, as git peels; null if `oid` isn't a tag. A fetch passes its request's budget. */
  peel(oid: string, budget = this.#call()): Promise<string | null> {
    return peel(this.#sql, oid, budget);
  }

  /** Of the commits a fetching client says it has (the first MAX_HAVES), the ones a ref here reaches. */
  have(oids: string[], budget = fetchBudget()): Promise<string[]> {
    return commonCommits(this.#sql, oids, budget);
  }

  /** A pack of what `want` reaches beyond `common` (objects the client has, from `have`); InputError for a want no ref reaches. */
  send(want: string[], common: string[], opts: SendOptions, budget = fetchBudget()): Promise<PackStream> {
    return send(this.#sql, this.#log, want, common, opts, budget);
  }

  /**
   * Stores a pushed pack, then moves the refs. A `pushStarted` mark is on disk while it runs; at
   * its end, however it ends, gc's mark is set if anything is left in quarantine, and the push mark cleared.
   */
  async receive(pack: Buffer, moves: RefMove[], budget = pushBudget(this.limits)): Promise<ReceiveResult> {
    await writable(this.#sql);

    // Counted before the mark is written, and uncounted in `finally` however the mark's write ends.
    this.#pushing++;

    try {
      if (this.#pushing === 1) await setMeta(this.#sql, "pushStarted", String(Date.now()));

      return await receive(this.#sql, { log: this.#log, hooks: this.#hooks, limits: this.limits }, pack, moves, budget);
    } finally {
      this.#pushing--;

      try {
        await settlePushes(this.#sql, () => this.#pushing === 0);
      } catch (e) {
        // The push's own result stands, its refs may have moved: the mark stays, and the next needsGc settles it.
        this.#log.warn("push mark not settled", { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  /**
   * True while objects no ref reaches may be stored (a refused, failed or killed push, a ref moved
   * off its history, a fork's dropped branches), until a gc completes. Hosts ask on start and after writes, and
   * schedule gc. Safe to repeat: it reads durable marks, turning a dead push's into gc's first.
   */
  async needsGc(): Promise<boolean> {
    if (this.#pushing === 0 && (await getMeta(this.#sql, "pushStarted")) !== null) await settlePushes(this.#sql, () => this.#pushing === 0);

    return (await getMeta(this.#sql, "gcNeeded")) !== null;
  }

  /** Why gc must wait: a push or a copy under way (a copy's objects have no ref until its last page lands them). */
  async #busy(d: Sql): Promise<string | null> {
    if (this.#pushing) return "a push is under way";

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
  importPage(page: Buffer, fence: number): Promise<Cursor | null> {
    return importPage(this.#sql, page, fence, this.limits.maxFileBytes, this.#call());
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

