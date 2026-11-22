import { GC_DELETE_BATCH_BYTES, GC_DELETE_BATCH_ROWS, GC_PAGE_ROWS, GC_PLAN_BYTES, READ_BATCH_IDS } from "./limits.js";
import { publish } from "./connected.js";
import { Db, type Tx } from "./db.js";
import { LimitError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import { type Mark, type Marking, type Stored, mark as chosenMark } from "./format/marked.js";
import { OID_RAW_BYTES, type ObjectType } from "./format/objects.js";
import { unmetered } from "./meter.js";
import type { Log } from "./seams.js";
import { type Sql, chunks, marks } from "./sql.js";
import { deleteMeta, markGcNeeded } from "./storage.js";

export interface GcResult {
  reachable: number;
  deleted: number;
  ms: number;
}

const PAGES = {
  objects: "SELECT oid AS k, oid, size, type FROM objects WHERE oid > ? ORDER BY oid LIMIT ?",
  deltas: `SELECT oid AS k, oid, size FROM deltas WHERE oid > ? AND NOT EXISTS
    (SELECT 1 FROM objects WHERE objects.oid = deltas.oid) ORDER BY oid LIMIT ?`,
  danglingDeltas: `SELECT oid AS k, oid, size FROM deltas WHERE oid > ? AND NOT EXISTS
    (SELECT 1 FROM objects WHERE objects.oid = deltas.base) ORDER BY oid LIMIT ?`,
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

const PLAN_PAGE_OVERHEAD_BYTES = 256;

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

    this.#bytes += rows.length * (OID_RAW_BYTES + (dead ? Float64Array.BYTES_PER_ELEMENT : 0)) + PLAN_PAGE_OVERHEAD_BYTES;

    if (this.#bytes > this.maxBytes) throw new LimitError(`gc's pending changes are over ${this.maxBytes / 2 ** 20} MiB`);

    const oids = Buffer.from(rows.map((row) => row.oid).join(""), "hex");

    if (oids.length !== rows.length * OID_RAW_BYTES) throw new Error("the gc plan contains an invalid object id");

    if (dead) {
      this.dead.push({ oids, sizes: Float64Array.from(rows, (row) => row.size) });
      this.deleted += rows.length;
    } else this.live.push(oids);
  }
}

function ids(packed: Buffer): string[] {
  const out: string[] = [];

  for (let at = 0; at < packed.length; at += OID_RAW_BYTES) out.push(packed.toString("hex", at, at + OID_RAW_BYTES));

  return out;
}

async function planCollection(sql: Sql, d: Db, chosen: Mark, maxPlanBytes: number): Promise<GcPlan> {
  const marking: Marking = await chosen(d);
  const plan = new GcPlan(maxPlanBytes);

  return withHandle(() => marking.close(), async () => {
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

    const orphans = `SELECT oid AS k, oid, 0 AS size FROM quarantine WHERE oid > ?
      AND NOT EXISTS (SELECT 1 FROM objects WHERE objects.oid = quarantine.oid)
      AND NOT EXISTS (SELECT 1 FROM deltas WHERE deltas.oid = quarantine.oid) ORDER BY oid LIMIT ?`;

    for await (const page of pages(sql, orphans)) {
      const verdicts = marking.ids(page.map((r) => r.oid));

      plan.add("dead", page.filter((_, i) => verdicts[i] === "dead"));
    }

    return plan;
  });
}

function* deadRows(dead: DeadPage[]): Generator<{ oid: string; size: number }> {
  for (const { oids, sizes } of dead) {
    for (const [i, size] of sizes.entries()) {
      const at = i * OID_RAW_BYTES;

      yield { oid: oids.toString("hex", at, at + OID_RAW_BYTES), size };
    }
  }
}

function* deleteBatches(rows: Iterable<{ oid: string; size: number }>): Generator<string[]> {
  let batch: string[] = [];
  let size = 0;

  for (const { oid, size: n } of rows) {
    if (batch.length && (size + n > GC_DELETE_BATCH_BYTES || batch.length >= GC_DELETE_BATCH_ROWS)) {
      yield batch;

      batch = [];
      size = 0;
    }

    batch.push(oid);
    size += n;
  }

  if (batch.length) yield batch;
}

async function quarantine(d: Tx, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH_IDS)) {
    await d.run(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(part.length)})`, ...part);
  }
}

export async function collectGarbage(sql: Sql, log: Log, chosen: Mark = chosenMark, maxPlanBytes = GC_PLAN_BYTES): Promise<GcResult> {
  const t = performance.now();
  const d = new Db(sql, unmetered());
  const { reachable, deleted, dead, live } = await planCollection(sql, d, chosen, maxPlanBytes);

  if (dead.length) await d.transaction(markGcNeeded);

  for (const { oids } of dead) await d.transaction((tx) => quarantine(tx, ids(oids)));

  for (const page of live) await d.transaction((tx) => publish(tx, ids(page), []));

  for (const batch of deleteBatches(deadRows(dead))) {
    await d.transaction(async (tx) => {
      for (const table of ["objects", "deltas", "quarantine", "parents", "special"]) await tx.run(`DELETE FROM ${table} WHERE oid IN (${marks(batch.length)})`, ...batch);
    });
  }

  for await (const page of pages(sql, PAGES.danglingDeltas)) {
    for (const batch of deleteBatches(page)) {
      await d.transaction((tx) => tx.run(`DELETE FROM deltas WHERE oid IN (${marks(batch.length)})`, ...batch));
    }
  }

  await d.transaction((tx) => deleteMeta(tx, "gcNeeded"));

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable, deleted, ms });

  return { reachable, deleted, ms };
}
