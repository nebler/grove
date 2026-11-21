import { SELECT_BYTES } from "../src/limits.js";
import { LimitError } from "../src/errors.js";
import { addon, selectsOf } from "../src/format/addon.js";
import { parseCommit } from "../src/format/objects.js";
import { rustSelected, selected } from "../src/format/selected.js";
import type { Sql } from "../src/sql.js";
import { dbOf, meterOf } from "../test/repos.js";
import { memorySql } from "../test/sqlite.js";

const [what, file, kind] = process.argv.slice(2);

if ((what !== "run" && what !== "own") || file === undefined || (kind !== "clone" && kind !== "fetch")) throw new Error("usage: select-bench.ts run|own <file> clone|fetch");

const gc = globalThis.gc;

if (gc === undefined) throw new Error("run with node --expose-gc");

const MIB = 2 ** 20;

const fetchDb = (sql: Sql) => dbOf(sql, meterOf({ bytes: 1 << 30, items: 1_000_000 }));

async function asked(sql: Sql): Promise<[string[], string[]]> {
  const [main] = await sql.execute<{ oid: string }>("SELECT oid FROM refs WHERE name = 'refs/heads/main'");

  if (main === undefined) throw new Error("no main");

  if (kind === "clone") return [[main.oid], []];

  let at = main.oid;

  for (let i = 0; i < 100; i++) {
    const o = await fetchDb(sql).object(at);

    at = o === null ? at : (parseCommit(o.data).parents[0] ?? at);
  }

  return [[main.oid], [at]];
}

async function held(): Promise<number> {
  gc?.();
  await new Promise((resolve) => setImmediate(resolve));
  gc?.();

  const m = process.memoryUsage();

  return m.heapUsed + m.external;
}

const opts = { includeTag: false, thin: true };

async function run(from: string) {
  const sql = memorySql({ from });
  const [wants, common] = await asked(sql);

  const chosen = async () => {
    const p = await selected(fetchDb(sql), wants, common, opts);
    let entries = 0;

    for (const part of p.parts()) entries += part.length;

    p.close();

    return { objects: p.objects, deltas: p.deltas, entries };
  };

  const counts = await chosen();

  await held();

  const startTime = performance.now();

  await chosen();

  const ms = performance.now() - startTime;
  const before = await held();
  const p = await selected(fetchDb(sql), wants, common, opts);
  const atMade = await held();

  p.close();
  console.log(JSON.stringify({ kind, ms: Math.round(ms), ...counts, heldMiB: Number(((atMade - before) / MIB).toFixed(1)) }));
}

async function ownBytes(from: string): Promise<number> {
  const sql = memorySql({ from });
  const [wants, common] = await asked(sql);
  const selects = selectsOf(addon);

  const fits = async (maxBytes: number) => {
    try {
      const p = await rustSelected(selects, () => {}, { maxBytes })(fetchDb(sql), wants, common, opts);

      for (const part of p.parts()) void part;

      p.close();

      return true;
    } catch (e) {
      if (e instanceof LimitError) return false;

      throw e;
    }
  };

  let [low, high] = [0, SELECT_BYTES];

  while (high - low > 4096) {
    const mid = Math.floor((low + high) / 2);

    if (await fits(mid)) high = mid;
    else low = mid;
  }

  return high;
}

if (what === "run") await run(file);
else console.log(JSON.stringify({ kind, ownMiB: Number(((await ownBytes(file)) / MIB).toFixed(2)) }));
