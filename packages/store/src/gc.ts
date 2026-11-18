// Garbage collection deletes the objects no ref reaches: a refused or killed push's, a deleted
// branch's. It holds the repository's lock alone (Repository.gc), so while it marks and deletes no
// ref moves, no push stores and no fetch reads: an object it finds dead stays dead until it is gone.
//
// 1. Mark: walk from every ref; what the walk doesn't reach is dead.
// 2. Put every dead object back into quarantine, so a gc stopped half-way never leaves an object
//    out of quarantine (known whole) without the objects it names.
// 3. Take the live objects that are in quarantine out of it.
// 4. Delete the dead, a batch a transaction, from every table.
// 5. Clear the "gc needed" mark.
// Each step is its own transaction, within Rivet's limit on one. A crash between two leaves the
// mark or the quarantine for the next gc, which starts over.
import { publish } from "./connected.js";
import { Db } from "./db.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, rawEntries, tagTarget } from "./format/objects.js";
import { unmetered } from "./meter.js";
import type { Log } from "./seams.js";
import { READ_BATCH, type Sql, chunks, marks } from "./sql.js";
import { deleteMeta, inflate } from "./storage.js";

/**
 * Rows one transaction moves into or out of quarantine, and rows one query of the marking reads.
 * Each row changes at most a page of the table and one of its index: 16 MiB, far under Rivet's
 * 128 MiB of changed pages per transaction.
 */
export const MOVE_ROWS = 2000;

// What one delete transaction removes, at most: well under Rivet's 128 MiB of changed pages.
const DELETE_BYTES = 32 << 20;
const DELETE_ROWS = 500;

/** The objects a commit, tag or tree names. A tree's blobs go straight into `seen`: they are never read. */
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

/** Every object `roots` reach: commits, tags, trees, and the blobs the trees name (never read). */
async function reachable(d: Db, roots: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  let frontier = roots;

  while (frontier.length) {
    const next: string[] = [];

    for (const part of chunks([...new Set(frontier)].filter((o) => !seen.has(o)), READ_BATCH)) {
      const found = await d.lookUp(part);

      for (const s of found) seen.add(s.oid);

      for await (const o of d.objects(found.filter((s) => s.type !== "blob"))) {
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

// Each lists a table in key order, MOVE_ROWS a query, with each row's size where it has one: no
// query returns a whole table. gc reads them unmetered: it is the store's own job, and these are
// ids and sizes, not bodies.
const PAGES = {
  refs: "SELECT name AS k, oid, 0 AS size FROM refs WHERE name > ? ORDER BY name LIMIT ?",
  objects: "SELECT oid AS k, oid, size FROM objects WHERE oid > ? ORDER BY oid LIMIT ?",
  deltas: "SELECT oid AS k, oid, size FROM deltas WHERE oid > ? ORDER BY oid LIMIT ?",
  quarantine: "SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ? ORDER BY oid LIMIT ?",
};

async function* pages(sql: Sql, query: string): AsyncGenerator<{ oid: string; size: number }> {
  let after = "";

  for (;;) {
    const rows = await sql.execute<{ k: string; oid: string; size: number }>(query, after, MOVE_ROWS);

    yield* rows;

    if (rows.length < MOVE_ROWS) return;

    after = rows.at(-1)?.k ?? after;
  }
}

/** What the refs reach (`live`); every other object and delta, with its size (`dead`); and the live ones still in quarantine. */
async function mark(sql: Sql, d: Db): Promise<{ live: Set<string>; dead: Map<string, number>; toPublish: string[] }> {
  const roots: string[] = [];

  for await (const r of pages(sql, PAGES.refs)) roots.push(r.oid);

  const live = await reachable(d, roots);
  const dead = new Map<string, number>();

  for await (const r of pages(sql, PAGES.objects)) if (!live.has(r.oid)) dead.set(r.oid, r.size);

  // A delta row of a dead object, or of one already gone, goes too.
  for await (const r of pages(sql, PAGES.deltas)) if (!live.has(r.oid) && !dead.has(r.oid)) dead.set(r.oid, r.size);

  const toPublish: string[] = [];

  // Quarantine ends empty: what a ref reaches leaves it, the rest is deleted with it.
  for await (const r of pages(sql, PAGES.quarantine)) {
    if (live.has(r.oid)) toPublish.push(r.oid);
    else if (!dead.has(r.oid)) dead.set(r.oid, 0);
  }

  return { live, dead, toPublish };
}

/** The dead in delete batches of at most DELETE_BYTES and DELETE_ROWS. */
function deleteBatches(dead: Map<string, number>): string[][] {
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

async function quarantine(d: Db, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH)) {
    await d.run(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(part.length)})`, ...part);
  }
}

/** Runs gc's steps (above). The caller holds the lock alone. */
export async function collectGarbage(sql: Sql, log: Log): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const { live, dead, toPublish } = await mark(sql, d);

  const steps: ((tx: Db) => Promise<void>)[] = [
    ...chunks([...dead.keys()], MOVE_ROWS).map((part) => (tx: Db) => quarantine(tx, part)),
    ...chunks(toPublish, MOVE_ROWS).map((part) => (tx: Db) => publish(tx, part)),
    ...deleteBatches(dead).map((b) => async (tx: Db) => {
      for (const table of ["objects", "deltas", "quarantine", "parents", "special"]) await tx.run(`DELETE FROM ${table} WHERE oid IN (${marks(b.length)})`, ...b);
    }),
    (tx) => deleteMeta(tx, "gcNeeded"),
  ];

  for (const step of steps) await d.transaction(step);

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable: live.size, deleted: dead.size, ms });

  return { reachable: live.size, deleted: dead.size, ms };
}
