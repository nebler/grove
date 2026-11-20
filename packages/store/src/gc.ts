// Garbage collection deletes the objects no ref reaches: a refused or killed push's, a deleted
// branch's. It holds the repository's lock alone (Repository.gc), so while it marks and deletes no
// ref moves, no push stores and no fetch reads: an object it finds dead stays dead until it is gone.
//
// 1. Mark: walk from every ref; what the walk doesn't reach is dead. Who walks is GROVE_FORMAT's
//    choice (format/switch/mark.ts's `mark`, driven in format/marked.ts); here the tables are paged and
//    each row given its verdict. A marking that fails (a body it cannot read, the Rust's walk past
//    its memory, a stored tree that trees name only as a file) stops gc before step 2: nothing is
//    written, and the repository needs a gc as much as it did.
// 2. Put every dead object back into quarantine, so a gc stopped half-way never leaves an object
//    out of quarantine (known whole) without the objects it names.
// 3. Take the live objects that are in quarantine out of it.
// 4. Delete the dead, a batch a transaction, from every table.
// 5. Clear the "gc needed" mark.
// Each step is its own transaction, within Rivet's limit on one. A crash between two leaves the
// mark or the quarantine for the next gc, which starts over.
import { publish } from "./connected.js";
import { Db } from "./db.js";
import { type Mark, type Marking, type Stored, closeAfterError } from "./format/marked.js";
import type { ObjectType } from "./format/objects.js";
import { mark as chosenMark } from "./format/switch.js";
import { unmetered } from "./meter.js";
import type { Log } from "./seams.js";
import { READ_BATCH, type Sql, chunks, marks } from "./sql.js";
import { deleteMeta } from "./storage.js";

/**
 * Rows one transaction moves into or out of quarantine, and rows one query of the marking reads.
 * Each row changes at most a page of the table and one of its index: 16 MiB, far under Rivet's
 * 128 MiB of changed pages per transaction.
 */
export const MOVE_ROWS = 2000;

// What one delete transaction removes, at most: well under Rivet's 128 MiB of changed pages.
const DELETE_BYTES = 32 << 20;
const DELETE_ROWS = 500;

export interface GcResult {
  /** The stored objects kept. */
  reachable: number;
  deleted: number;
  ms: number;
}

// Each lists a table in key order, MOVE_ROWS a query, with each row's size where it has one: no
// query returns a whole table. gc reads them unmetered: it is the store's own job, and these are
// ids and sizes, not bodies.
const PAGES = {
  refs: "SELECT name AS k, oid, 0 AS size FROM refs WHERE name > ? ORDER BY name LIMIT ?",
  objects: "SELECT oid AS k, oid, size, type FROM objects WHERE oid > ? ORDER BY oid LIMIT ?",
  deltas: "SELECT oid AS k, oid, size FROM deltas WHERE oid > ? ORDER BY oid LIMIT ?",
  quarantine: "SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ? ORDER BY oid LIMIT ?",
};

type Row = { oid: string; size: number; type: ObjectType };

/** The rows of `query`, a page of at most MOVE_ROWS at a time. */
async function* pages(sql: Sql, query: string): AsyncGenerator<Row[]> {
  let after = "";

  for (;;) {
    const rows = await sql.execute<Row & { k: string }>(query, after, MOVE_ROWS);

    yield rows;

    if (rows.length < MOVE_ROWS) return;

    after = rows.at(-1)?.k ?? after;
  }
}

/** What gc's marking came to. */
interface Marked {
  /** The stored objects kept. */
  reachable: number;
  /** Every other object and delta, with its size. */
  dead: Map<string, number>;
  /** The live ones still in quarantine. */
  toPublish: string[];
}

/** What `chosen` marks of the database, its marking closed whatever happens. */
async function mark(sql: Sql, d: Db, chosen: Mark): Promise<Marked> {
  const roots: string[] = [];

  for await (const page of pages(sql, PAGES.refs)) for (const r of page) roots.push(r.oid);

  const marking: Marking = await chosen(d, roots);
  let marked: Marked;

  try {
    let reachable = 0;
    const dead = new Map<string, number>();

    for await (const page of pages(sql, PAGES.objects)) {
      const verdicts = marking.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));

      page.forEach((r, k) => {
        if (verdicts[k] === "dead") dead.set(r.oid, r.size);
        else reachable += 1;
      });
    }

    // A delta row of a dead object, or of one already gone, goes too.
    for await (const page of pages(sql, PAGES.deltas)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      page.forEach((r, k) => {
        if (verdicts[k] === "dead" && !dead.has(r.oid)) dead.set(r.oid, r.size);
      });
    }

    const toPublish: string[] = [];

    // Quarantine ends empty: what a ref reaches leaves it, the rest is deleted with it; under
    // GROVE_FORMAT=both, a row the two markings disagree on stays.
    for await (const page of pages(sql, PAGES.quarantine)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      page.forEach((r, k) => {
        if (verdicts[k] === "live") toPublish.push(r.oid);
        else if (verdicts[k] === "dead" && !dead.has(r.oid)) dead.set(r.oid, 0);
      });
    }

    marked = { reachable, dead, toPublish };
  } catch (e) {
    closeAfterError([() => marking.close()]);
    throw e;
  }

  marking.close();

  return marked;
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

/**
 * Runs gc's steps (above). The caller holds the lock alone. A marking that throws stops gc before
 * its first write, and what it threw is thrown as it is: the database is as it was, the "gc
 * needed" mark included, so the host tries again when it would have. `chosen` is GROVE_FORMAT's
 * marking unless a test hands in its own.
 */
export async function collectGarbage(sql: Sql, log: Log, chosen: Mark = chosenMark): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const { reachable, dead, toPublish } = await mark(sql, d, chosen);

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

  log.info("gc done", { reachable, deleted: dead.size, ms });

  return { reachable, deleted: dead.size, ms };
}
