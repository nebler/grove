// GC holds the repository lock alone so the refs and objects stay fixed while it collects.
//
// 1. Mark from the refs, page the verdicts and close the marking before the first write.
// 2. Quarantine all dead objects before deleting any, so an interrupted gc leaves no
//    published dead object whose dependencies may have been deleted.
// 3. Publish live objects that a previous operation left in quarantine.
// 4. Delete dead rows in bounded transactions.
// 5. Clear gcNeeded.
// A crash between steps leaves gcNeeded or quarantine for the next gc, which starts over.
import { GC_DELETE_BATCH_BYTES, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, GC_PLAN_BYTES, READ_BATCH_IDS } from "./limits.js";
import { publish } from "./connected.js";
import { Db } from "./db.js";
import { LimitError } from "./errors.js";
import { closeAfterError } from "./format/addon.js";
import { type Mark, type Marking, type Stored, mark as chosenMark } from "./format/marked.js";
import type { ObjectType } from "./format/objects.js";
import { unmetered } from "./meter.js";
import type { Log } from "./seams.js";
import { type Sql, chunks, marks } from "./sql.js";
import { deleteMeta } from "./storage.js";

/** A quarantine batch fits under Rivet's 128 MiB limit even when every row changes two pages. */

// What one delete transaction removes, at most: well under Rivet's 128 MiB of changed pages.

export interface GcResult {
  /** The stored objects kept. */
  reachable: number;
  deleted: number;
  ms: number;
}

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
    const rows = await sql.execute<Row & { k: string }>(query, after, GC_PAGE_ROWS);

    yield rows;

    if (rows.length < GC_PAGE_ROWS) return;

    after = rows.at(-1)?.k ?? after;
  }
}

// The plan keeps verdicts until the walk closes so a failed mark writes nothing.
const ID_BYTES = 20;

type DeadPage = { oids: Buffer; sizes: Float64Array };

class GcPlan {
  readonly dead: DeadPage[] = [];
  readonly live: Buffer[] = [];
  reachable = 0;
  deleted = 0;
  #bytes = 0;

  constructor(readonly maxBytes: number) {}

  add(side: "dead" | "live", rows: Row[]) {
    if (!rows.length) return;

    const dead = side === "dead";

    this.#bytes += rows.length * (ID_BYTES + (dead ? 8 : 0)) + 256;

    if (this.#bytes > this.maxBytes) throw new LimitError(`gc's pending changes are over ${this.maxBytes / 2 ** 20} MiB`);

    const oids = Buffer.from(rows.map((row) => row.oid).join(""), "hex");

    if (oids.length !== rows.length * ID_BYTES) throw new Error("the gc plan contains an invalid object id");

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

async function mark(sql: Sql, d: Db, chosen: Mark, maxPlanBytes: number): Promise<GcPlan> {
  const marking: Marking = await chosen(d);
  const plan = new GcPlan(maxPlanBytes);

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

      if (batch.length && (size + n > GC_DELETE_BATCH_BYTES || batch.length >= GC_DELETE_BATCH_ROWS)) {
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
  for (const part of chunks(oids, READ_BATCH_IDS)) {
    await d.run(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(part.length)})`, ...part);
  }
}

/** Collects unreachable objects while the caller holds the repository lock alone. */
export async function collectGarbage(sql: Sql, log: Log, chosen: Mark = chosenMark, maxPlanBytes = GC_PLAN_BYTES): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const { reachable, deleted, dead, live } = await mark(sql, d, chosen, maxPlanBytes);

  for (const { oids } of dead) await d.transaction((tx) => quarantine(tx, ids(oids)));

  // Selection reads parents from commit bodies even when the index has no rows for them.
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
