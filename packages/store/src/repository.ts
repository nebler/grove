// A versioned, forkable file store in one SQL database: git's objects and refs, files and
// history over them, packs in and out. One Repository per database, kept for the database's life
// (an actor's, a Durable Object's): it counts the writes under way, which gc relies on.
import { type Cursor, copyCursor, copyUnderWay, exportPage, importPage } from "./copy.js";
import { type CommitInput, checkCommit, writeCommit } from "./commit.js";
import { ReadOnlyError } from "./errors.js";
import { type PathStat, listDir, readCommitObject, readFile, resolve, statPath } from "./files.js";
import { type TreeEntry, parseTree, tagTarget } from "./format/objects.js";
import { GcRaced, type GcResult, collectGarbage } from "./gc.js";
import { type ReceiveResult, receive } from "./receive.js";
import { type Change, type CommitInfo, commitInfo, diff, log, readObject } from "./history.js";
import { type RefChange, type RefMove, type RefResult, changesOf, moveRefs } from "./refs.js";
import { type Hooks, type Limits, type Log, silent, unlimited } from "./seams.js";
import { commonObjects } from "./select.js";
import { type PackStream, type SendOptions, send } from "./send.js";
import type { Sql } from "./sql.js";
import { type Metrics, type Settings, clearAll, deleteMeta, fullRef, getMeta, getRefs, initSettings, metricsOf, migrate, readSettings, setMeta, writeSettings } from "./storage.js";

export type GcOutcome = GcResult | { deferred: string };

export interface RepositoryOptions {
  log?: Log;
  hooks?: Hooks;
  limits?: Limits;
}

export class Repository {
  readonly #sql: Sql;
  readonly #log: Log;
  readonly #hooks: Hooks;
  readonly limits: Limits;
  // A crash ends every push, so these in-memory counters are exact: `#pushing` is the pushes
  // under way, `#writes` counts every write begun (a gc gives up if it moved while marking).
  #pushing = 0;
  #writes = 0;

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

  configure(s: Partial<Settings>): Promise<void> {
    return writeSettings(this.#sql, s);
  }

  refs(): Promise<Map<string, string>> {
    return getRefs(this.#sql);
  }

  /** A commit id for a branch, a full ref name, HEAD or a commit id; null if there is none. */
  resolve(ref: string): Promise<string | null> {
    return resolve(this.#sql, ref);
  }

  /** Moves refs, each only if it is where the caller expects; all in one transaction. */
  async updateRefs(moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }> {
    await this.#writable();
    this.#writes++;

    const results = await this.#sql.transaction((tx) => moveRefs(tx, moves));

    return { results, moved: changesOf(results) };
  }


  /** The file at `path` on `ref`; null if there is none (or it is a directory or submodule). */
  read(ref: string, path: string): Promise<Uint8Array | null> {
    return readFile(this.#sql, ref, path);
  }

  stat(ref: string, path: string): Promise<PathStat | null> {
    return statPath(this.#sql, ref, path);
  }

  /** The entries of the directory at `path` ("" or left out: the root). */
  list(ref: string, path = ""): Promise<TreeEntry[]> {
    return listDir(this.#sql, ref, path);
  }

  /** Commits `changes` on top of the branch, moving it only if it is still where it was read. */
  async commit(c: CommitInput): Promise<{ commit: string; moved: RefChange }> {
    const { defaultBranch } = await this.#writable();
    const branch = fullRef(c.branch ?? defaultBranch);

    checkCommit(c, branch, this.limits);
    this.#writes++;

    return this.#sql.transaction((tx) => writeCommit(tx, branch, c));
  }


  /** Commits from `ref` back along first parents, newest first. */
  log(ref: string, opts: { limit?: number; offset?: number } = {}): Promise<CommitInfo[]> {
    return log(this.#sql, ref, opts);
  }

  /** The paths that differ between two commits (or refs), sorted. */
  diff(from: string, to: string): Promise<Change[]> {
    return diff(this.#sql, from, to);
  }

  async readCommit(oid: string): Promise<CommitInfo | null> {
    const c = await readCommitObject(this.#sql, oid);

    return c ? commitInfo(oid, c) : null;
  }

  async readTree(oid: string): Promise<TreeEntry[] | null> {
    const t = await readObject(this.#sql, oid, "tree");

    return t ? parseTree(t) : null;
  }

  readBlob(oid: string): Promise<Uint8Array | null> {
    return readObject(this.#sql, oid, "blob");
  }

  /** The object an annotated tag points at, or null if `oid` isn't one. */
  async peel(oid: string): Promise<string | null> {
    const t = await readObject(this.#sql, oid, "tag");

    return t ? tagTarget(t) : null;
  }


  /** Of the objects a fetching client says it has, the ones this repository has too. */
  have(oids: string[]): Promise<string[]> {
    return commonObjects(this.#sql, oids);
  }

  /** A pack of what `want` reaches beyond `common` (objects the client has, from `have`). */
  send(want: string[], common: string[], opts: SendOptions): Promise<PackStream> {
    return send(this.#sql, this.#log, want, common, opts);
  }

  /**
   * Stores a pushed pack, then moves the refs. While it runs a mark in meta says a push is under
   * way, so a host that finds it on start (`interruptedPush`) knows to gc.
   */
  async receive(pack: Buffer, moves: RefMove[]): Promise<ReceiveResult> {
    await this.#writable();
    this.#writes++;

    if (this.#pushing++ === 0) await setMeta(this.#sql, "pushStarted", String(Date.now()));

    try {
      const result = await receive(this.#sql, { log: this.#log, hooks: this.#hooks, limits: this.limits }, pack, moves);

      if (result.moved.length) await setMeta(this.#sql, "lastPushAt", new Date().toISOString());

      return result;
    } finally {
      if (--this.#pushing === 0) await deleteMeta(this.#sql, "pushStarted");
    }
  }

  /** True once after a start that found a push the process died in: its objects need a gc. */
  async interruptedPush(): Promise<boolean> {
    if (this.#pushing || !(await getMeta(this.#sql, "pushStarted"))) return false;

    await deleteMeta(this.#sql, "pushStarted");

    return true;
  }

  async #writable(): Promise<Settings> {
    const s = await this.settings();

    if (s.readOnly) throw new ReadOnlyError();

    return s;
  }


  /** Deletes objects no ref reaches. Waits for pushes under way, and gives up if a write began while it marked. */
  async gc(): Promise<GcOutcome> {
    if (this.#pushing) return { deferred: "a push is under way" };

    // A copy's objects have no ref until its last page lands its refs.
    if (await copyUnderWay(this.#sql)) return { deferred: "a copy is under way" };

    const writes = this.#writes;

    try {
      return await collectGarbage(this.#sql, this.#log, () => this.#writes === writes && this.#pushing === 0);
    } catch (e) {
      if (e instanceof GcRaced) return { deferred: e.message };

      throw e;
    }
  }

  /** One page of this repository for a copy of it (see `copyFrom`). */
  exportPage(cursor: Cursor): Promise<Buffer> {
    return exportPage(this.#sql, cursor);
  }

  /** Starts making this repository a copy of `source` (a name, kept as `copiedFrom`) or resumes it: the cursor to export next, or null when done. */
  copyFrom(source: string): Promise<Cursor | null> {
    return copyCursor(this.#sql, source);
  }

  /** Imports a page `exportPage` made; returns the next cursor, or null when the copy is complete. */
  importPage(page: Buffer): Promise<Cursor | null> {
    this.#writes++;

    return importPage(this.#sql, page);
  }

  /** When a push last moved a ref, as an ISO date; null if none has. */
  lastPushAt(): Promise<string | null> {
    return getMeta(this.#sql, "lastPushAt");
  }

  /** Forgets the last push's time: a fork starts without one. */
  async clearPushTime(): Promise<void> {
    await deleteMeta(this.#sql, "lastPushAt");
  }

  /** What `copyFrom` recorded once a copy completed. */
  copiedFrom(): Promise<string | null> {
    return getMeta(this.#sql, "copiedFrom");
  }

  /** Empties the database (objects, refs, settings), for a host that can't destroy one. */
  clear(): Promise<void> {
    return clearAll(this.#sql);
  }

  metrics(): Promise<Metrics> {
    return metricsOf(this.#sql);
  }
}

