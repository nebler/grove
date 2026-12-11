import { CHECK_BYTES, READ_BATCH_IDS } from "../src/limits.js";
import { gateOf } from "../src/sql.js";
import { existsSync } from "node:fs";
import { PushedObjects } from "../src/connected.js";
import { Db } from "../src/db.js";
import { addon, checksOf } from "../src/format/addon.js";
import { type NewChecks, checks, rustChecks } from "../src/format/checked.js";
import { unmetered } from "../src/meter.js";
import { type RefResult, moveRefs } from "../src/refs.js";
import { chunks } from "../src/sql.js";
import { Git } from "../test/oracle.js";
import { newRepo } from "../test/repos.js";
import { memorySql } from "../test/sqlite.js";

const [what, file] = process.argv.slice(2);

if ((what !== "make" && what !== "run" && what !== "own") || file === undefined) throw new Error("usage: check-bench.ts make|run|own <file>");

const gc = globalThis.gc;

if (gc === undefined) throw new Error("run with node --expose-gc");

const COMMITS = 12_000;

function history(): Buffer {
  const out: string[] = [];
  const blob = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const path = (n: number) => `d${String(n % 20).padStart(2, "0")}/f${Math.floor(n / 20) % 10}`;
  let first = `commit refs/heads/main\nmark :1\ncommitter t <t@t> 1 +0000\n${blob("first")}`;

  for (let n = 0; n < 200; n++) first += `M 644 inline ${path(n)}\n${blob(`${n} 0`)}`;

  out.push(first);

  for (let i = 1; i <= COMMITS; i++) {
    out.push(`commit refs/heads/main\nmark :${i + 1}\ncommitter t <t@t> ${i + 1} +0000\n${blob(`c${i}`)}from :${i}\nM 644 inline ${path(i)}\n${blob(`${i % 200} ${i}`)}`);
  }

  return Buffer.from(out.join(""));
}

async function make(to: string) {
  if (existsSync(to)) throw new Error(`${to} exists`);

  const git = new Git();

  try {
    git.bytes(history(), "fast-import", "--quiet");

    const sql = memorySql();
    const repo = await newRepo(sql);
    const pushed = await repo.receive(git.pack(["main"], "--delta-base-offset"), []);

    if (pushed.unpack !== "ok") throw new Error(`the pack was refused: ${pushed.unpack}`);

    await sql.execute("INSERT INTO meta (k, v) VALUES ('tip', ?)", git.run("rev-parse", "main"));
    await sql.execute(`VACUUM INTO '${to}'`);
  } finally {
    git.remove();
  }
}

async function loaded(from: string) {
  const sql = memorySql({ from });
  const [tip] = await sql.execute<{ v: string }>("SELECT v FROM meta WHERE k = 'tip'");
  const [pack] = await sql.execute<{ id: number }>("SELECT id FROM packs");

  if (tip === undefined || pack === undefined) throw new Error("the store has no tip or no pack");

  await sql.execute("UPDATE packs SET state = 'quarantine' WHERE id = ?", pack.id);

  const pushed = new PushedObjects(Infinity, Infinity);
  const d = new Db(gateOf(sql), unmetered());
  const rows = await sql.execute<{ oid: string }>("SELECT lower(hex(oid)) AS oid FROM located WHERE pack = ? ORDER BY at", pack.id);

  pushed.pack = pack.id;

  for (const part of chunks(rows.map((r) => r.oid), READ_BATCH_IDS)) {
    const quarantined = (await d.lookUpForCheck(part, pack.id)).flatMap((f) => (f.quarantined ? [f] : []));

    for await (const o of d.bodies(quarantined)) pushed.add(o.oid, o.type, o.data);
  }

  return { sql, tip: tip.v, pushed, objects: rows.length };
}

async function moved(from: string, checks: NewChecks): Promise<RefResult[]> {
  const { sql, tip, pushed } = await loaded(from);

  return new Db(gateOf(sql), unmetered()).transaction((tx) => moveRefs(tx, [{ name: "refs/heads/main", expect: null, to: tip }], { pushed, check: { make: checks } }));
}

async function held(): Promise<number> {
  gc?.();
  await new Promise((resolve) => setImmediate(resolve));
  gc?.();

  const m = process.memoryUsage();

  return m.heapUsed + m.external;
}

const MIB = 2 ** 20;

async function run(from: string) {
  const { sql, tip, pushed, objects } = await loaded(from);

  await held();

  const start = performance.now();
  const results = await new Db(gateOf(sql), unmetered()).transaction((tx) => moveRefs(tx, [{ name: "refs/heads/main", expect: null, to: tip }], { pushed, check: { make: checks } }));
  const ms = performance.now() - start;

  if (!results.every((r) => r.ok)) throw new Error(`the move was refused: ${JSON.stringify(results)}`);

  let atSettled = 0;

  const measuring: NewChecks = () => {
    const inner = checks();

    return {
      offer: (oid, type, data) => inner.offer(oid, type, data),
      check: async (store, root, old) => {
        const r = await inner.check(store, root, old);

        atSettled = await held();

        return r;
      },
      forget: () => inner.forget(),
      close: () => inner.close(),
    };
  };

  const again = await loaded(from);
  const before = await held();

  await new Db(gateOf(again.sql), unmetered()).transaction((tx) => moveRefs(tx, [{ name: "refs/heads/main", expect: null, to: again.tip }], { pushed: again.pushed, check: { make: measuring } }));

  console.log(JSON.stringify({ ms: Math.round(ms), objects, heldMiB: Number(((atSettled - before) / MIB).toFixed(1)) }));
}

async function ownBytes(from: string): Promise<number> {
  const newCheck = checksOf(addon);
  const fits = async (maxBytes: number) => (await moved(from, rustChecks(newCheck, () => {}, maxBytes))).every((r) => r.ok);
  let [low, high] = [0, CHECK_BYTES];

  while (high - low > 1024) {
    const mid = Math.floor((low + high) / 2);

    if (await fits(mid)) high = mid;
    else low = mid;
  }

  return high;
}

if (what === "make") await make(file);
else if (what === "run") await run(file);
else console.log(JSON.stringify({ checkMiB: Number(((await ownBytes(file)) / MIB).toFixed(2)) }));
