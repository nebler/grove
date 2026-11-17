// Garbage collection: deletes the objects no ref reaches, such as a refused push's. It runs
// holding the repository's lock alone (Repository.gc), so no ref moves, no push stores and no
// fetch reads while it marks and deletes: what it marks dead stays dead until it is gone.
import { type Budget, unboundedJob } from "./budget.js";
import { MOVE_ROWS, quarantine, release } from "./connected.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, rawEntries, tagTarget } from "./format/objects.js";
import { readObjects, sizesOf } from "./reads.js";
import type { Log } from "./seams.js";
import { READ_BATCH, type Sql, chunks, marks } from "./sql.js";
import { deleteMeta, inflate } from "./storage.js";

// Each delete is its own transaction, well under Rivet's 128 MiB of changed pages.
const DELETE_BYTES = 32 << 20;
const DELETE_ROWS = 500;

/** The objects a commit, tag or tree points at; a tree's blobs are only marked, never loaded. */
function pointsAt(type: ObjectType, data: Buffer, seen: Set<string>): string[] {
  if (type === "commit") {
    const c = parseCommit(data);

    return [c.tree, ...c.parents];
  }

  if (type === "tag") {
    const target = tagTarget(data);

    return target ? [target] : [];
  }

  if (type !== "tree") return [];

  const next: string[] = [];

  for (const e of rawEntries(data)) {
    if (e.mode === TREE_MODE) next.push(e.oid);
    else if (e.mode !== SUBMODULE_MODE) seen.add(e.oid);
  }

  return next;
}

/**
 * Every object reachable from `roots`: commits, tags, trees and the blobs the trees name (blobs
 * never read). Read a run at a time.
 */
async function reachable(d: Sql, roots: string[], budget: Budget): Promise<Set<string>> {
  const seen = new Set<string>();
  let frontier = roots;

  while (frontier.length) {
    const next: string[] = [];

    for (const part of chunks([...new Set(frontier)].filter((o) => !seen.has(o)), READ_BATCH)) {
      const sized = await sizesOf(d, part, budget, { bodies: "nonblob" });

      for (const s of sized) seen.add(s.oid);

      for await (const o of readObjects(d, sized.filter((s) => s.type !== "blob"), budget)) {
        // A loop, not push(...): a tree's entries can outnumber what a call takes as arguments.
        for (const n of pointsAt(o.type, inflate(o), seen)) next.push(n);
      }
    }

    frontier = next;
  }

  return seen;
}

export interface GcResult {
  reachable: number;
  deleted: number;
  ms: number;
}

/** What marking found. */
interface Marked {
  /** What the refs reach. */
  live: Set<string>;
  /** The rest (oid -> size). */
  dead: Map<string, number>;
  /** Objects in quarantine that a ref reaches. */
  held: string[];
}

/** Every row of `table`, MOVE_ROWS a query in key order: no query returns a whole table. */
async function* pages(d: Sql, table: "objects" | "deltas" | "quarantine" | "refs"): AsyncGenerator<{ oid: string; size: number }> {
  const [key, size] = table === "refs" ? ["name", "0"] : table === "quarantine" ? ["oid", "0"] : ["oid", "size"];

  for (let after = "", n = MOVE_ROWS; n === MOVE_ROWS;) {
    const rows = await d.execute<{ k: string; oid: string; size: number }>(
      `SELECT ${key} AS k, oid, ${size} AS size FROM ${table} WHERE ${key} > ? ORDER BY ${key} LIMIT ?`, after, MOVE_ROWS);

    yield* rows;
    n = rows.length;
    after = rows.at(-1)?.k ?? after;
  }
}

async function mark(d: Sql): Promise<Marked> {
  // A job over the whole repository, not a request's: the host schedules it.
  const budget = unboundedJob();
  const roots: string[] = [];

  for await (const r of pages(d, "refs")) roots.push(r.oid);

  const live = await reachable(d, roots, budget);
  const dead = new Map<string, number>();

  for await (const r of pages(d, "objects")) if (!live.has(r.oid)) dead.set(r.oid, r.size);

  // A delta row of a dead object (or one whose object is already gone) goes too.
  for await (const r of pages(d, "deltas")) if (!live.has(r.oid) && !dead.has(r.oid)) dead.set(r.oid, r.size);

  const held: string[] = [];

  // Quarantine ends empty: what a ref reaches leaves it, the rest is deleted with it.
  for await (const r of pages(d, "quarantine")) {
    if (live.has(r.oid)) held.push(r.oid);
    else if (!dead.has(r.oid)) dead.set(r.oid, 0);
  }

  return { live, dead, held };
}

/** Splits the dead into delete batches of about DELETE_BYTES or DELETE_ROWS; none for none. */
function batchesOf(dead: Map<string, number>): string[][] {
  const out: string[][] = [];
  let size = 0;

  for (const [oid, n] of dead) {
    const last = out.at(-1);

    if (!last || size + n > DELETE_BYTES || last.length >= DELETE_ROWS) {
      out.push([oid]);
      size = n;
    } else {
      last.push(oid);
      size += n;
    }
  }

  return out;
}

/**
 * Marks what the refs reach, then, a transaction per step: puts every dead object back into
 * quarantine (so a gc stopped half-way never leaves an object counted whole without the objects
 * it names), takes what a ref reaches out of it, deletes the dead in batches, and clears the
 * mark. A crash between steps leaves the mark or the quarantine for the next gc.
 */
export async function collectGarbage(d: Sql, log: Log): Promise<GcResult> {
  const t = performance.now();
  const { live, dead, held } = await mark(d);

  const steps: ((tx: Sql) => Promise<void>)[] = [
    ...chunks([...dead.keys()], MOVE_ROWS).map((part) => (tx: Sql) => quarantine(tx, part)),
    ...chunks(held, MOVE_ROWS).map((part) => (tx: Sql) => release(tx, part)),
    ...batchesOf(dead).map((b) => async (tx: Sql) => {
      for (const table of ["objects", "deltas", "quarantine", "special"]) await tx.execute(`DELETE FROM ${table} WHERE oid IN (${marks(b.length)})`, ...b);
    }),
    (tx) => deleteMeta(tx, "gcNeeded"),
  ];

  for (const step of steps) await d.transaction(step);

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable: live.size, deleted: dead.size, ms });

  return { reachable: live.size, deleted: dead.size, ms };
}
