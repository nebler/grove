// Garbage collection deletes the objects no ref reaches: a refused or killed push's, a deleted
// branch's. It holds the repository's lock alone (Repository.gc), so while it marks and deletes no
// ref moves, no push stores and no fetch reads: an object it finds dead stays dead until it is gone.
//
// 1. Mark: walk from every ref (format/marked.ts); here the tables are paged and each row given
//    its verdict. A marking that fails (a body it cannot read, the walk past its memory, a stored
//    tree that trees name only as a file) stops gc before step 2: nothing is written, and the
//    repository needs a gc as much as it did.
// 2. Put every dead object back into quarantine, so a gc stopped half-way never leaves an object
//    out of quarantine (known whole) without the objects it names.
// 3. Take the live objects that are in quarantine out of it.
// 4. Delete the dead, a batch a transaction, from every table.
// 5. Clear the "gc needed" mark.
// Each step is its own transaction, within Rivet's limit on one. A crash between two leaves the
// mark or the quarantine for the next gc, which starts over.
import { publish } from "./connected.js";
import { LimitError } from "./errors.js";
import { Db } from "./db.js";
import { closeAfterError } from "./format/addon.js";
import { type Mark, type Marking, type Stored, mark as chosenMark } from "./format/marked.js";
import type { ObjectType } from "./format/objects.js";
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
  objects: "SELECT oid AS k, oid, size, type FROM objects WHERE oid > ? ORDER BY oid LIMIT ?",
  deltas: `SELECT oid AS k, oid, size FROM deltas WHERE oid > ? AND NOT EXISTS
    (SELECT 1 FROM objects WHERE objects.oid = deltas.oid) ORDER BY oid LIMIT ?`,
  quarantine: `SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ? ORDER BY oid LIMIT ?`,
};

type Row = { oid: string; size: number; type: ObjectType };

async function* pages(sql: Sql, query: string): AsyncGenerator<Row[]> {
  let after = "";

  for (;;) {
    const rows = await sql.execute<Row & { k: string }>(query, after, MOVE_ROWS);

    yield rows;

    if (rows.length < MOVE_ROWS) return;

    after = rows.at(-1)?.k ?? after;
  }
}

// The plan keeps verdicts until the walk closes so a failed mark writes nothing.
const ID_BYTES = 20;
const PLAN_BYTES = 256 << 20;

type DeadPage = { oids: Buffer; sizes: Float64Array };

class GcPlan {
  readonly dead: DeadPage[] = [];
  readonly live: Buffer[] = [];
  reachable = 0;
  deleted = 0;
  #bytes = 0;

  add(side: "dead" | "live", rows: Row[]) {
    if (!rows.length) return;

    const dead = side === "dead";

    this.#bytes += rows.length * (ID_BYTES + (dead ? 8 : 0)) + 256;

    if (this.#bytes > PLAN_BYTES) throw new LimitError(`gc's pending changes are over ${PLAN_BYTES / 2 ** 20} MiB`);

    const oids = Buffer.from(rows.map((row) => row.oid).join(""), "hex");

    if (dead) {
      this.dead.push({ oids, sizes: Float64Array.from(rows, (row) => row.size) });
      this.deleted += rows.length;
    } else this.live.push(oids);
  }
}

function ids(packed: Buffer): string[] {
  const out: string[] = [];

  for (let at = 0; at < packed.length; at += ID_BYTES) out.push(packed.toString("hex", at, at + ID_BYTES));

  return out;
}

async function mark(sql: Sql, d: Db, chosen: Mark): Promise<GcPlan> {
  const marking: Marking = await chosen(d);
  const plan = new GcPlan();

  try {
    for await (const page of pages(sql, PAGES.objects)) {
      const verdicts = marking.objects(page.map((r): Stored => ({ oid: r.oid, type: r.type })));

      plan.reachable += verdicts.filter((verdict) => verdict === "live").length;
      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    for await (const page of pages(sql, PAGES.deltas)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    for await (const page of pages(sql, PAGES.quarantine)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("live", page.filter((_, i) => verdicts[i] === "live"));
    }

    // Only dangling quarantine rows need a separate deletion record.
    const orphans = `SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ?
      AND NOT EXISTS (SELECT 1 FROM objects WHERE objects.oid = quarantine.oid)
      AND NOT EXISTS (SELECT 1 FROM deltas WHERE deltas.oid = quarantine.oid) ORDER BY oid LIMIT ?`;

    for await (const page of pages(sql, orphans)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }
  } catch (e) {
    closeAfterError(() => marking.close());
    throw e;
  }

  marking.close();

  return plan;
}

function* deleteBatches(dead: DeadPage[]): Generator<string[]> {
  let batch: string[] = [];
  let size = 0;

  for (const { oids, sizes } of dead) {
    for (const [i, n] of sizes.entries()) {
      const at = i * ID_BYTES;

      if (batch.length && (size + n > DELETE_BYTES || batch.length >= DELETE_ROWS)) {
        yield batch;

        batch = [];
        size = 0;
      }

      batch.push(oids.toString("hex", at, at + ID_BYTES));
      size += n;
    }
  }

  if (batch.length) yield batch;
}

async function quarantine(d: Db, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH)) {
    await d.run(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(part.length)})`, ...part);
  }
}

/**
 * Runs gc's steps (above). The caller holds the lock alone. A marking that throws stops gc before
 * its first write, and what it threw is thrown as it is: the database is as it was, the "gc
 * needed" mark included, so the host tries again when it would have. `chosen` defaults to
 * format/marked.ts's marking unless a test hands in its own.
 */
export async function collectGarbage(sql: Sql, log: Log, chosen: Mark = chosenMark): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const { reachable, deleted, dead, live } = await mark(sql, d, chosen);

  for (const { oids } of dead) await d.transaction((tx) => quarantine(tx, ids(oids)));

  for (const page of live) await d.transaction((tx) => publish(tx, ids(page), []));

  for (const batch of deleteBatches(dead)) {
    await d.transaction(async (tx) => {
      for (const table of ["objects", "deltas", "quarantine", "parents", "special"]) await tx.run(`DELETE FROM ${table} WHERE oid IN (${marks(batch.length)})`, ...batch);
    });
  }

  await d.transaction((tx) => deleteMeta(tx, "gcNeeded"));

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable, deleted, ms });

  return { reachable, deleted, ms };
}
