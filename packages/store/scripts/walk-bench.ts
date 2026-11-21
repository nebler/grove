import { WALK_BYTES } from "../src/limits.js";
import { existsSync } from "node:fs";
import { LimitError } from "../src/errors.js";
import { addon, walksOf } from "../src/format/addon.js";
import { reached, rustReached } from "../src/format/reached.js";
import type { Sql } from "../src/sql.js";
import { Git } from "../test/oracle.js";
import { dbOf, newRepo } from "../test/repos.js";
import { memorySql } from "../test/sqlite.js";

const [what, file] = process.argv.slice(2);

if ((what !== "make" && what !== "run" && what !== "own") || file === undefined) throw new Error("usage: walk-bench.ts make|run|own <file>");

const gc = globalThis.gc;

if (gc === undefined) throw new Error("run with node --expose-gc");

function history(): Buffer {
  const out: string[] = [];
  const blob = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;

  for (let i = 1; i <= 50_000; i++) {
    const from = i > 1 ? `from :${i - 1}\n` : "";
    let merge = "";

    if (i % 50 === 0) {
      out.push(`commit refs/heads/side\nmark :${100_000 + i}\nauthor t <t@t> ${i} +0000\ncommitter t <t@t> ${i} +0000\n${blob(`side ${i}`)}${from}M 644 inline s.txt\n${blob(String(i))}`);
      merge = `merge :${100_000 + i}\n`;
    }

    out.push(`commit refs/heads/main\nmark :${i}\nauthor t <t@t> ${i} +0000\ncommitter t <t@t> ${i} +0000\n${blob(`c${i}`)}${from}${merge}M 644 inline n.txt\n${blob(String(i))}`);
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
    let had: string | null = null;

    for (let back = 45_000; back >= 0; back -= 5_000) {
      const to = git.run("rev-parse", `main~${back}`);
      const pack = git.pack(had === null ? [to] : [to, `^${had}`], "--delta-base-offset");
      const pushed = await repo.receive(pack, [{ name: "refs/heads/main", expect: had, to }]);

      if (!pushed.results.every((r) => r.ok)) throw new Error(`the push was refused: ${JSON.stringify(pushed.results)}`);

      had = to;
    }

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

interface Counting {
  sql: Sql;
  count(): number;
}

function counting(sql: Sql, last: number, at: () => Promise<void>): Counting {
  let n = 0;

  return {
    sql: {
      execute: async (query, ...params) => {
        n += 1;

        if (n === last) await at();

        return sql.execute(query, ...params);
      },
      transaction: (fn) => sql.transaction(fn),
    },
    count: () => n,
  };
}

const MIB = 2 ** 20;

async function run(from: string) {
  const sql = memorySql({ from });
  const target = ["1".repeat(40)];
  const warm = counting(sql, 0, async () => {});

  await reached(dbOf(warm.sql), target);

  const statements = warm.count();

  await held();

  const startTime = performance.now();

  await reached(dbOf(sql), target);

  const ms = performance.now() - startTime;
  const before = await held();
  let atLast = 0;

  const measured = counting(sql, statements, async () => {
    atLast = await held();
  });

  await reached(dbOf(measured.sql), target);
  console.log(JSON.stringify({ ms: Math.round(ms), statements, heldMiB: Number(((atLast - before) / MIB).toFixed(1)) }));
}

async function ownBytes(sql: Sql, target: string[]): Promise<number> {
  const walks = walksOf(addon);

  const fits = (maxBytes: number) =>
    rustReached(walks, () => {}, maxBytes)(dbOf(sql), target).then(
      () => true,
      (e: Error) => {
        if (e instanceof LimitError) return false;

        throw e;
      },
    );

  let [low, high] = [0, WALK_BYTES];

  while (high - low > 1024) {
    const mid = Math.floor((low + high) / 2);

    if (await fits(mid)) high = mid;
    else low = mid;
  }

  return high;
}

if (what === "make") await make(file);
else if (what === "run") await run(file);
else console.log(JSON.stringify({ walkMiB: Number(((await ownBytes(memorySql({ from: file }), ["1".repeat(40)])) / MIB).toFixed(2)) }));
