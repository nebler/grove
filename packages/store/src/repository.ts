// A versioned, forkable file store in one SQL database: git's objects and refs, files and
// history over them, packs in and out. One Repository per database, kept for the database's life
// (an actor's, a Durable Object's): it counts the pushes under way, so gc waits for them.
import { type Cursor, copyCursor, copyUnderWay, exportPage, importPage } from "./copy.js";
import { type CommitInput, checkCommit, writeCommit } from "./commit.js";
import { ReadOnlyError } from "./errors.js";
import { type PathStat, listDir, readCommitObject, readFile, resolve, statPath } from "./files.js";
import { type TreeEntry, parseTree, tagTarget } from "./format/objects.js";
import { GcRaced, type GcResult, collectGarbage } from "./gc.js";
import { type ReceiveResult, receive, settlePushes } from "./receive.js";
import { type Change, type CommitInfo, commitInfo, diff, log, readObject } from "./history.js";
import { type RefChange, type RefMove, type RefResult, changesOf, keepOnly, moveRefs } from "./refs.js";
import { type Hooks, type Limits, type Log, silent, unlimited } from "./seams.js";
import { commonObjects } from "./select.js";
import { type PackStream, type SendOptions, send } from "./send.js";
import type { Sql } from "./sql.js";
import {
  type Metrics, type Settings, clearAll, deleteMeta, fullRef, getMeta, getRefs, initSettings, metricsOf, migrate, readSettings, setMeta, writeSettings,
} from "./storage.js";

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
  // Pushes under way in this process (a crash ends them all). gc waits for them, or it could refuse
  // one by deleting its objects first; gc's safety rests on the generation, not this (gc.ts).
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

  /**
   * Moves refs in one transaction, each only if it is where the caller expects and its target is
   * a whole graph; each move succeeds or is refused on its own (see `results`), not all or none.
   */
  async updateRefs(moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }> {
    await this.#writable();

    const results = await this.#sql.transaction((tx) => moveRefs(tx, moves));

    return { results, moved: changesOf(results) };
  }

  /**
   * Keeps only the ref `keep` (a fork's defaultBranchOnly): every object goes back into quarantine
   * first, so nothing the dropped refs reached is served, then gc keeps what `keep` reaches. Safe to repeat.
   */
  async keepOnly(keep: string): Promise<void> {
    await this.#writable();
    await keepOnly(this.#sql, keep);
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

  /** The commit `oid`; null if there is none a ref has reached. */
  async readCommit(oid: string): Promise<CommitInfo | null> {
    const c = (await resolve(this.#sql, oid)) === oid ? await readCommitObject(this.#sql, oid) : null;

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

  /** A pack of what `want` reaches beyond `common` (objects the client has, from `have`); InputError for a want no ref reaches. */
  send(want: string[], common: string[], opts: SendOptions): Promise<PackStream> {
    return send(this.#sql, this.#log, want, common, opts);
  }

  /**
   * Stores a pushed pack, then moves the refs. A `pushStarted` mark is on disk while it runs; at
   * its end, however it ends, gc's mark is set if anything is left in quarantine, and the push mark cleared.
   */
  async receive(pack: Buffer, moves: RefMove[]): Promise<ReceiveResult> {
    await this.#writable();

    if (this.#pushing++ === 0) await setMeta(this.#sql, "pushStarted", String(Date.now()));

    try {
      const result = await receive(this.#sql, { log: this.#log, hooks: this.#hooks, limits: this.limits }, pack, moves);

      if (result.moved.length) await setMeta(this.#sql, "lastPushAt", new Date().toISOString());

      return result;
    } finally {
      // If this throws, the push mark stays, and the next start's needsGc settles it.
      await settlePushes(this.#sql, --this.#pushing === 0);
    }
  }

  /**
   * True while objects no ref reaches may be stored (a refused, failed or killed push, a ref moved
   * off its history, `keepOnly`), until a gc completes. Hosts ask on start and after writes, and
   * schedule gc. Safe to repeat: it reads durable marks, turning a dead push's into gc's first.
   */
  async needsGc(): Promise<boolean> {
    if (this.#pushing === 0 && (await getMeta(this.#sql, "pushStarted")) !== null) await settlePushes(this.#sql, true);

    return (await getMeta(this.#sql, "gcNeeded")) !== null;
  }

  async #writable(): Promise<Settings> {
    const s = await this.settings();

    if (s.readOnly) throw new ReadOnlyError();

    return s;
  }

  /** Deletes objects no ref or pin reaches. Waits for pushes and copies under way, and gives up if a ref moved or a read began while it marked. */
  async gc(): Promise<GcOutcome> {
    if (this.#pushing) return { deferred: "a push is under way" };

    // A copy's objects have no ref until its last page lands its refs.
    if (await copyUnderWay(this.#sql)) return { deferred: "a copy is under way" };

    try {
      return await collectGarbage(this.#sql, this.#log);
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

