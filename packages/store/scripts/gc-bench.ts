import { GC_WALK_BYTES } from "../src/limits.js";
import { gateOf } from "../src/sql.js";
import { existsSync } from "node:fs";
import { LimitError } from "../src/errors.js";
import { collectGarbage } from "../src/gc.js";
import { addon, walksOf } from "../src/format/addon.js";
import { rustMark } from "../src/format/marked.js";
import { silent } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "../test/oracle.js";
import { newRepo } from "../test/repos.js";
import { memorySql } from "../test/sqlite.js";

const [what, file] = process.argv.slice(2);

if ((what !== "make" && what !== "run" && what !== "own") || file === undefined) throw new Error("usage: gc-bench.ts make|run|own <file>");

const gc = globalThis.gc;

if (gc === undefined) throw new Error("run with node --expose-gc");

const COMMITS = 50_000;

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

  out.push(`commit refs/heads/gone\ncommitter t <t@t> ${COMMITS + 2} +0000\n${blob("gone")}from :${COMMITS + 1}\nM 644 inline gone\n${blob("gone")}`);

  return Buffer.from(out.join(""));
}

async function make(to: string) {
  if (existsSync(to)) throw new Error(`${to} exists`);

  const git = new Git();

  try {
    git.bytes(history(), "fast-import", "--quiet");

    const sql = memorySql();
    const repo = await newRepo(sql);
    let had: string | null = null;

    for (let back = COMMITS - 5_000; back >= 0; back -= 5_000) {
      const at = git.run("rev-parse", `main~${back}`);
      const pack = git.pack(had === null ? [at] : [at, `^${had}`], "--delta-base-offset");
      const pushed = await repo.receive(pack, [{ name: "refs/heads/main", expect: had, to: at }]);

      if (!pushed.results.every((r) => r.ok)) throw new Error(`the push was refused: ${JSON.stringify(pushed.results)}`);

      had = at;
    }

    const gone = git.run("rev-parse", "gone");
    const pushed = await repo.receive(git.pack([gone, "^main"]), [{ name: "refs/heads/gone", expect: null, to: gone }]);

    if (!pushed.results.every((r) => r.ok)) throw new Error("the branch was refused");

    await repo.updateRefs([{ name: "refs/heads/gone", expect: gone, to: null }]);
    await sql.execute(`VACUUM INTO '${to}'`);
  } finally {
    git.remove();
  }
}

async function held(): Promise<number> {
  gc?.();
  await new Promise((resolve) => setImmediate(resolve));
  gc?.();

  const m = process.memoryUsage();

  return m.heapUsed + m.external;
}

function pausing(sql: Sql, at: () => Promise<void>): Sql {
  let paused = false;

  return {
    execute: async (query, ...params) => {
      if (!paused && query.startsWith("SELECT oid AS k, oid, size, type FROM objects")) {
        paused = true;
        await at();
      }

      return sql.execute(query, ...params);
    },
    transaction: (fn) => sql.transaction(fn),
  };
}

const MIB = 2 ** 20;

async function run(from: string) {
  const timed = memorySql({ from });

  await held();

  const startTime = performance.now();
  const result = await collectGarbage(gateOf(timed), silent);
  const ms = performance.now() - startTime;
  const measured = memorySql({ from });
  const before = await held();
  let atPages = 0;

  await collectGarbage(gateOf(
    pausing(measured, async () => {
      atPages = await held();
    })),
    silent,
  );

  console.log(JSON.stringify({ ms: Math.round(ms), kept: result.reachable, deleted: result.deleted, heldMiB: Number(((atPages - before) / MIB).toFixed(1)) }));
}

async function ownBytes(from: string): Promise<number> {
  const walks = walksOf(addon);

  const fits = (maxBytes: number) =>
    collectGarbage(gateOf(memorySql({ from })), silent, rustMark(walks, () => {}, maxBytes)).then(
      () => true,
      (e: Error) => {
        if (e instanceof LimitError) return false;

        throw e;
      },
    );

  let [low, high] = [0, GC_WALK_BYTES];

  while (high - low > 1024) {
    const mid = Math.floor((low + high) / 2);

    if (await fits(mid)) high = mid;
    else low = mid;
  }

  return high;
}

if (what === "make") await make(file);
else if (what === "run") await run(file);
else console.log(JSON.stringify({ walkMiB: Number(((await ownBytes(file)) / MIB).toFixed(2)) }));
