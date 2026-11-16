// A versioned, forkable file store in one SQL database: git's objects and refs, files and
// history over them, packs in and out. One Repository per database, kept for the database's life
// (an actor's, a Durable Object's): it counts the writes under way, which gc relies on.
import { type Cursor, copyCursor, copyUnderWay, exportPage, importPage } from "./copy.js";
import { ConflictError, InputError, LimitError, ReadOnlyError } from "./errors.js";
import { buildTree, commitAt, findPath, flatten, readCommitObject, resolve, SUBMODULE, TREE, validPath } from "./files.js";
import { type Commit, type ObjectType, type TreeEntry, encodeCommit, parseTree, tagTarget } from "./format/objects.js";
import { GcRaced, type GcResult, collectGarbage } from "./gc.js";
import { type ReceiveResult, receive } from "./receive.js";
import { type RefChange, type RefMove, type RefResult, changesOf, moveRefs, validRefName } from "./refs.js";
import { type Hooks, type Limits, type Log, silent, unlimited } from "./seams.js";
import { type PackStream, type SendOptions, commonObjects, send } from "./send.js";
import type { Sql } from "./sql.js";
import { deleteMeta, fullRef, getMeta, getObject, getRef, getRefs, migrate, objectSize, putObject, setMeta } from "./storage.js";

export interface Person {
  name: string;
  email: string;
}

export interface CommitInfo {
  oid: string;
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

export interface CommitInput {
  /** The branch to commit to; the default branch when left out. */
  branch?: string;
  /** Where the branch must be: a commit id, or null for a new branch. Left out, it isn't checked. */
  expect?: string | null;
  /** Each path's new content, or null to delete it. */
  changes: Record<string, Uint8Array | string | null>;
  message: string;
  author?: Person;
}

export interface Settings {
  defaultBranch: string;
  readOnly: boolean;
}

export interface Change {
  path: string;
  status: "added" | "deleted" | "modified";
}

export interface Metrics {
  objects: number;
  /** The objects' size as git counts it. */
  bytes: number;
  /** What they take compressed. */
  storedBytes: number;
}

export type GcOutcome = GcResult | { deferred: string };

export interface RepositoryOptions {
  log?: Log;
  hooks?: Hooks;
  limits?: Limits;
}

const GROVE: Person = { name: "grove", email: "grove@localhost" };

function signature(who: Person, at: Date): string {
  return `${who.name} <${who.email}> ${Math.floor(at.getTime() / 1000)} +0000`;
}

function commitInfo(oid: string, c: Commit): CommitInfo {
  return { oid, tree: c.tree, parents: c.parents, author: c.author, committer: c.committer, message: c.message };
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

  /** Creates the tables and sets the default branch of a new repository. Safe to repeat. */
  async init(opts: { defaultBranch: string }): Promise<void> {
    await migrate(this.#sql);
    await this.#sql.execute("INSERT OR IGNORE INTO meta (k, v) VALUES ('defaultBranch', ?)", opts.defaultBranch);
  }

  async settings(): Promise<Settings> {
    return {
      defaultBranch: (await getMeta(this.#sql, "defaultBranch")) ?? "main",
      readOnly: (await getMeta(this.#sql, "readOnly")) === "1",
    };
  }

  async configure(s: Partial<Settings>): Promise<void> {
    if (s.defaultBranch !== undefined) await setMeta(this.#sql, "defaultBranch", s.defaultBranch);

    if (s.readOnly !== undefined) await setMeta(this.#sql, "readOnly", s.readOnly ? "1" : "0");
  }

  // ---- refs ----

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

  // ---- files ----

  async read(ref: string, path: string): Promise<Uint8Array | null> {
    const e = await this.#entry(ref, path);

    if (!e || e.mode === TREE || e.mode === SUBMODULE) return null;

    return (await getObject(this.#sql, e.oid))?.data ?? null;
  }

  async stat(ref: string, path: string): Promise<{ mode: string; oid: string; size: number } | null> {
    const e = await this.#entry(ref, path);

    if (!e) return null;

    const size = e.mode === TREE || e.mode === SUBMODULE ? 0 : ((await objectSize(this.#sql, e.oid)) ?? 0);

    return { mode: e.mode, oid: e.oid, size };
  }

  /** The entries of the directory at `path` ("" or left out: the root). */
  async list(ref: string, path = ""): Promise<TreeEntry[]> {
    const e = await this.#entry(ref, path);

    if (!e || e.mode !== TREE) return [];

    return (await this.readTree(e.oid)) ?? [];
  }

  async #entry(ref: string, path: string): Promise<TreeEntry | null> {
    const oid = await this.resolve(ref);
    const commit = oid ? await readCommitObject(this.#sql, oid) : null;

    return commit ? findPath(this.#sql, commit.tree, path) : null;
  }

  /** Commits `changes` on top of the branch, moving it only if it is still where it was read. */
  async commit(c: CommitInput): Promise<{ commit: string; moved: RefChange }> {
    const { defaultBranch } = await this.#writable();
    const branch = fullRef(c.branch ?? defaultBranch);

    if (!validRefName(branch)) throw new InputError(`not a branch name: ${branch}`);

    for (const [path, content] of Object.entries(c.changes)) {
      if (!validPath(path)) throw new InputError(`not a path a commit can write: ${path}`);

      if (content !== null && Buffer.byteLength(content) > this.limits.maxFileBytes) {
        throw new LimitError(`${path} is over the limit of ${this.limits.maxFileBytes >> 20} MiB per file`);
      }
    }

    this.#writes++;

    const at = new Date();

    return this.#sql.transaction(async (tx) => {
      const current = await getRef(tx, branch);

      if (c.expect !== undefined && c.expect !== current) throw new ConflictError(branch, c.expect, current);

      const files = current ? await flatten(tx, (await commitAt(tx, current)).commit.tree) : new Map<string, TreeEntry>();

      for (const [path, content] of Object.entries(c.changes)) {
        if (content === null) {
          files.delete(path);
          continue;
        }

        files.set(path, { mode: "100644", name: path, oid: await putObject(tx, "blob", Buffer.from(content)) });
      }

      const who = c.author ?? GROVE;

      const commit: Commit = {
        tree: await buildTree(tx, files),
        parents: current ? [current] : [],
        author: signature(who, at),
        committer: signature(who, at),
        message: c.message.endsWith("\n") ? c.message : `${c.message}\n`,
      };

      const oid = await putObject(tx, "commit", encodeCommit(commit));
      const [result] = await moveRefs(tx, [{ name: branch, expect: current, to: oid }]);

      // The branch was read in this transaction and its name checked: the move can't be refused.
      if (!result?.ok) throw new Error(`commit: ${result?.reason ?? "no result"}`);

      return { commit: oid, moved: result.change };
    });
  }

  // ---- history ----

  /** Commits from `ref` back along first parents, newest first. */
  async log(ref: string, opts: { limit?: number; offset?: number } = {}): Promise<CommitInfo[]> {
    const limit = opts.limit ?? 20;
    const skip = opts.offset ?? 0;
    const out: CommitInfo[] = [];
    let at = await this.resolve(ref);

    for (let i = 0; at && out.length < limit; i++) {
      const c = await readCommitObject(this.#sql, at);

      if (!c) break;

      if (i >= skip) out.push(commitInfo(at, c));

      at = c.parents[0] ?? null;
    }

    return out;
  }

  /** The paths that differ between two commits (or refs), sorted. */
  async diff(from: string, to: string): Promise<Change[]> {
    const [a, b] = await Promise.all([commitAt(this.#sql, from), commitAt(this.#sql, to)]);
    const [before, after] = await Promise.all([flatten(this.#sql, a.commit.tree), flatten(this.#sql, b.commit.tree)]);
    const out: Change[] = [];

    for (const [path, e] of after) {
      const old = before.get(path);

      if (!old) out.push({ path, status: "added" });
      else if (old.oid !== e.oid || old.mode !== e.mode) out.push({ path, status: "modified" });
    }

    for (const path of before.keys()) if (!after.has(path)) out.push({ path, status: "deleted" });

    return out.toSorted((x, y) => (x.path < y.path ? -1 : 1));
  }

  async readCommit(oid: string): Promise<CommitInfo | null> {
    const c = await readCommitObject(this.#sql, oid);

    return c ? commitInfo(oid, c) : null;
  }

  async readTree(oid: string): Promise<TreeEntry[] | null> {
    const t = await this.#object(oid, "tree");

    return t ? parseTree(t) : null;
  }

  readBlob(oid: string): Promise<Uint8Array | null> {
    return this.#object(oid, "blob");
  }

  /** The object an annotated tag points at, or null if `oid` isn't one. */
  async peel(oid: string): Promise<string | null> {
    const t = await this.#object(oid, "tag");

    return t ? tagTarget(t) : null;
  }

  async #object(oid: string, type: ObjectType): Promise<Buffer | null> {
    const o = await getObject(this.#sql, oid);

    return o?.type === type ? o.data : null;
  }

  // ---- packs ----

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

  // ---- upkeep ----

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
  async clear(): Promise<void> {
    await this.#sql.transaction(async (tx) => {
      for (const table of ["objects", "deltas", "quarantine", "refs", "meta"]) await tx.execute(`DELETE FROM ${table}`);
    });
  }

  async metrics(): Promise<Metrics> {
    const [n] = await this.#sql.execute<{ n: number; size: number; stored: number }>(
      "SELECT count(*) AS n, coalesce(sum(size), 0) AS size, coalesce(sum(length(z)), 0) AS stored FROM objects");

    return { objects: n?.n ?? 0, bytes: n?.size ?? 0, storedBytes: n?.stored ?? 0 };
  }
}

