// A push's check before its ref moves (format/checked.ts), through the TypeScript's and through the
// Rust's, on a first push of about 50,000 objects. scripts/bench-check.sh runs it; each run is a
// fresh process.
//
//   check-bench.ts make <file>    writes the store: 12,000 commits on main made by git fast-import,
//                                 each changing one of 200 files in 20 directories (so each brings a
//                                 commit, its tree, a directory's tree and a file: 48,222 objects
//                                 with the first commit's, within a push's 50,000), pushed as one
//                                 pack through Repository.receive with no ref to move, so that every
//                                 object is stored in quarantine, saved to <file>
//   check-bench.ts run <file> ts|rust
//                                 reads <file> into memory, holds every object as the push's own
//                                 (PushedObjects, as the push read its pack), and moves main to the
//                                 tip through moveRefs with that check: once timed; and once, on
//                                 another copy, to measure what the TypeScript's graph holds when its
//                                 check is settled, after a forced collection, above the same before.
//                                 Prints one line of JSON.
//   check-bench.ts own <file>     the Rust's check's own bytes at their largest: the least `maxBytes`
//                                 its check settles within, found by halving, each on a fresh copy.
//
// Node 24's `process.memoryUsage()` does not count what the addon tells V8 of, so the Rust's own
// bytes are found apart. Run with node --expose-gc.
import { existsSync } from "node:fs";
import { PushedObjects } from "../src/connected.js";
import { Db } from "../src/db.js";
import { CHECK_BYTES, type NewChecks, rustChecks, tsChecks } from "../src/format/checked.js";
import type { ObjectType } from "../src/format/objects.js";
import { checksOf } from "../src/format/switch.js";
import { decompress } from "../src/format/zlib.js";
import { unmetered } from "../src/meter.js";
import { type RefResult, moveRefs } from "../src/refs.js";
import { Git } from "../test/oracle.js";
import { newRepo } from "../test/repos.js";
import { memorySql } from "../test/sqlite.js";

const [what, file, mode] = process.argv.slice(2);

if ((what !== "make" && what !== "run" && what !== "own") || file === undefined || (what === "run" && mode !== "ts" && mode !== "rust")) throw new Error("usage: check-bench.ts make|own <file>, or run <file> ts|rust");

const gc = globalThis.gc;

if (gc === undefined) throw new Error("run with node --expose-gc");

const COMMITS = 12_000;

/** The fast-import stream: a first commit of 200 files, then 12,000 commits each changing one. */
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

/** A copy of the store, the tip to move main to, and every object held as the push's own, as receive.ts holds them. */
async function loaded(from: string) {
  const sql = memorySql({ from });
  const [tip] = await sql.execute<{ v: string }>("SELECT v FROM meta WHERE k = 'tip'");
  const pushed = new PushedObjects();
  const rows = await sql.execute<{ oid: string; type: ObjectType; size: number; z: Uint8Array }>("SELECT oid, type, size, z FROM objects");

  for (const r of rows) pushed.add(r.oid, r.type, r.type === "blob" ? Buffer.alloc(0) : decompress(Buffer.from(r.z), r.size));

  return { sql, tip: tip?.v ?? "", pushed, objects: rows.length };
}

/** main moved to the tip by `checks`, in one transaction, unmetered as the bench's own job. */
async function moved(from: string, checks: NewChecks): Promise<RefResult[]> {
  const { sql, tip, pushed } = await loaded(from);

  return new Db(sql, unmetered()).transaction((tx) => moveRefs(tx, [{ name: "refs/heads/main", expect: null, to: tip }], pushed, checks));
}

/** What the process holds after a forced collection: the heap in use and the external memory V8 knows of. */
async function held(): Promise<number> {
  gc?.();
  await new Promise((resolve) => setImmediate(resolve));
  gc?.();

  const m = process.memoryUsage();

  return m.heapUsed + m.external;
}

const MIB = 2 ** 20;

async function run(from: string, which: "ts" | "rust") {
  const checks: NewChecks = which === "ts" ? tsChecks : rustChecks(checksOf(await import("grove-format-napi")), () => {});
  // Untimed: the store read and the push's objects held, before the clock starts.
  const { sql, tip, pushed, objects } = await loaded(from);

  await held();

  const start = performance.now();
  const results = await new Db(sql, unmetered()).transaction((tx) => moveRefs(tx, [{ name: "refs/heads/main", expect: null, to: tip }], pushed, checks));
  const ms = performance.now() - start;

  if (!results.every((r) => r.ok)) throw new Error(`the move was refused: ${JSON.stringify(results)}`);

  // What the check holds once its root is settled, before the call closes it.
  let atSettled = 0;

  const measuring: NewChecks = () => {
    const inner = checks();

    return {
      mode: inner.mode,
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

  await new Db(again.sql, unmetered()).transaction((tx) => moveRefs(tx, [{ name: "refs/heads/main", expect: null, to: again.tip }], again.pushed, measuring));

  console.log(JSON.stringify({ mode: which, ms: Math.round(ms), objects, heldMiB: Number(((atSettled - before) / MIB).toFixed(1)) }));
}

/** The Rust's check's own bytes at their largest, as counted against its limit: the least `maxBytes` its check settles within. */
async function ownBytes(from: string): Promise<number> {
  const checks = checksOf(await import("grove-format-napi"));
  const fits = async (maxBytes: number) => (await moved(from, rustChecks(checks, () => {}, maxBytes))).every((r) => r.ok);
  let [low, high] = [0, CHECK_BYTES];

  while (high - low > 1024) {
    const mid = Math.floor((low + high) / 2);

    if (await fits(mid)) high = mid;
    else low = mid;
  }

  return high;
}

if (what === "make") await make(file);
else if (what === "run" && (mode === "ts" || mode === "rust")) await run(file, mode);
else console.log(JSON.stringify({ checkMiB: Number(((await ownBytes(file)) / MIB).toFixed(2)) }));
