import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteFile } from "../../../examples/workspace/sqlite.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "../test/oracle.js";

const SCENARIOS = ["pushes", "workspace", "amends", "branches", "large"] as const;
const [what, count] = process.argv.slice(2);
const n = Number(count);
const scenario = SCENARIOS.find((s) => s === what);

if (scenario === undefined || !Number.isSafeInteger(n) || n < 1) throw new Error(`usage: repack-bench.ts ${SCENARIOS.join("|")} <count>`);

const FILES = 500;
const SAMPLES = 30;
const dir = mkdtempSync(join(tmpdir(), "repack-bench-"));
const file = sqliteFile(join(dir, "repo.db"));
let statements = 0;

const counting = (sql: Sql): Sql => ({
  execute: (q, ...p) => {
    statements++;

    return sql.execute(q, ...p);
  },
  transaction: (fn) => sql.transaction((tx) => fn(counting(tx))),
});

const repo = new Repository(counting(file.sql));
let seed = 7;

const below = (k: number) => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;

  return Math.floor((seed / 2 ** 31) * k);
};

const pathOf = (i: number) => `src/d${i % 20}/f${i}.ts`;
const content = (tag: string) => `${tag}\n${Array.from({ length: 40 + below(160) }, (_, k) => `line ${k} ${below(1000)}`).join("\n")}\n`;
const anyFile = () => pathOf(below(FILES));

function changes(tag: string) {
  const out: Record<string, string> = {};

  for (let k = 1 + below(3); k > 0; k--) out[anyFile()] = content(tag);

  return out;
}

async function ms<T>(fn: () => Promise<T>): Promise<number> {
  const t = performance.now();

  await fn();

  return performance.now() - t;
}

async function median<T>(fn: () => Promise<T>, samples = SAMPLES): Promise<string> {
  const times: number[] = [];

  for (let i = 0; i < samples; i++) times.push(await ms(fn));

  times.sort((a, b) => a - b);

  return `${(times[Math.floor(times.length / 2)] ?? NaN).toFixed(2)} ms`;
}

type Stats = Record<string, string | number | boolean>;

async function disk(): Promise<Stats> {
  const [r] = await file.sql.execute<{ used: number; packs: number; packBytes: number; rows: number; rowBytes: number; loose: number; looseBytes: number }>(`SELECT
      ((SELECT page_count FROM pragma_page_count()) - (SELECT freelist_count FROM pragma_freelist_count())) * (SELECT page_size FROM pragma_page_size()) AS used,
      (SELECT count(*) FROM packs) AS packs, (SELECT coalesce(sum(bytes), 0) FROM packs) AS packBytes,
      (SELECT count(*) FROM located) AS rows, (SELECT coalesce(sum(len), 0) FROM located) AS rowBytes,
      (SELECT count(*) FROM objects) AS loose, (SELECT coalesce(sum(length(z)), 0) FROM objects) AS looseBytes`);

  if (!r) throw new Error("the database gave no row");

  const mib = (b: number) => `${(b / 2 ** 20).toFixed(2)} MiB`;

  return { used: mib(r.used), packs: r.packs, packBytes: mib(r.packBytes), deadInPacks: mib(r.packBytes - r.rowBytes - 32 * r.packs), entries: r.rows, loose: r.loose, looseBytes: mib(r.looseBytes) };
}

async function clone(): Promise<string> {
  const wants = [...new Set((await repo.refs()).values())];
  const before = statements;

  const took = await median(async () => {
    for await (const chunk of (await repo.send(wants, [], { ofs: true, thin: false })).chunks) if (!chunk.length) throw new Error("an empty piece of a pack");
  }, 5);

  return `${took}, ${(statements - before) / 5} statements`;
}

async function cold(): Promise<string> {
  const before = statements;

  try {
    return `${await median(() => new Repository(counting(file.sql)).read("main", anyFile()))}, ${((statements - before) / SAMPLES).toFixed(0)} statements`;
  } catch (e) {
    return `refused: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const reads = async (): Promise<Stats> => ({
  clone: await clone(),
  read: await median(() => repo.read("main", anyFile()), 200),
  cold: await cold(),
});

async function report(stage: string, extra: Stats = {}) {
  console.log(JSON.stringify({ stage, ...(await disk()), ...extra }));
}

async function collected(stage: string) {
  const before = statements;
  const gc = await repo.gc();

  await report(stage, { gc: "ms" in gc ? `${gc.ms} ms, ${statements - before} statements` : gc.deferred });
}

async function firstPushed(git: Git): Promise<string> {
  for (let i = 0; i < FILES; i++) git.write(pathOf(i), content(`file ${i}`));

  const tip = git.commit("first");

  await repo.receive(git.pack([tip], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: tip }]);

  return tip;
}

async function pushedOnto(git: Git, had: string, to: string) {
  const r = await repo.receive(git.pack([to, `^${had}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: had, to }]);

  if (!r.results.every((x) => x.ok)) throw new Error(JSON.stringify(r.results));
}

function committed(git: Git, tag: string): string {
  for (const [path, text] of Object.entries(changes(tag))) git.write(path, text);

  return git.commit(tag);
}

async function pushes(git: Git) {
  let had = await firstPushed(git);
  const times: number[] = [];

  for (let i = 1; i <= n; i++) {
    const tip = committed(git, `push ${i}`);

    times.push(await ms(() => pushedOnto(git, had, tip)));
    had = tip;
  }

  times.sort((a, b) => a - b);
  await report(`after ${n} pushes`, { push: `${(times[Math.floor(n / 2)] ?? NaN).toFixed(2)} ms`, needsGc: await repo.needsGc(), ...(await reads()) });
  await collected("after gc");

  for (let run = 2; await repo.needsGc(); run++) await collected(`after gc ${run}`);

  await report("after gc, reads", await reads());
  await collected("after one more gc");
}

async function workspace() {
  const tree: Record<string, string> = {};

  for (let i = 0; i < FILES; i++) tree[pathOf(i)] = content(`file ${i}`);

  let tip = (await repo.commit({ expect: null, message: "first", changes: tree })).commit;
  const tips = [tip];

  for (let i = 1; i <= n; i++) {
    tip = (await repo.commit({ expect: tip, message: `commit ${i}`, changes: changes(`commit ${i}`) })).commit;
    tips.push(tip);
  }

  const back = tips[Math.floor(tips.length / 2)] ?? tip;

  const history = async (): Promise<Stats> => ({
    ...(await reads()),
    readHalfBack: await median(() => repo.read(back, anyFile())),
    log50: await median(() => repo.log("main", { limit: 50 }), 10),
    diffHalf: await median(() => repo.diff(back, tip), 10),
  });

  await report(`after ${n} file-API commits`, { needsGc: await repo.needsGc(), ...(await history()) });
  await collected("after gc");
  await report("after gc, reads", await history());
}

async function amends(git: Git) {
  let had = await firstPushed(git);

  for (let i = 1; i <= n; i++) {
    let tip = had;

    for (let k = 0; k < 5; k++) tip = committed(git, `cycle ${i} commit ${k}`);

    await pushedOnto(git, had, tip);
    had = tip;

    for (const [path, text] of Object.entries(changes(`cycle ${i} amended`))) git.write(path, text);

    git.run("add", "-A");
    git.run("commit", "-q", "--amend", "-m", `cycle ${i} amended`);
    tip = git.run("rev-parse", "HEAD");
    await pushedOnto(git, had, tip);
    had = tip;

    if (i % 10 === 0) await collected(`after ${i} cycles of 5 commits pushed and the last amended and force-pushed, gc every 10`);
  }

  await report("end", { clone: await clone() });
}

async function branches(git: Git) {
  let had = await firstPushed(git);

  for (let i = 1; i <= n; i++) {
    git.run("checkout", "-q", "-b", "side");
    git.write("side.txt", Array.from({ length: 20_000 }, () => `${below(1e9)}`).join("\n"));

    const side = git.commit(`side ${i}`);

    git.run("checkout", "-q", "main");
    git.run("branch", "-q", "-D", "side");

    const tip = committed(git, `main ${i}`);

    const r = await repo.receive(git.pack([tip, side, `^${had}`], "--delta-base-offset", "--thin"),
      [{ name: "refs/heads/main", expect: had, to: tip }, { name: "refs/heads/side", expect: null, to: side }]);

    if (!r.results.every((x) => x.ok)) throw new Error(JSON.stringify(r.results));

    await repo.updateRefs([{ name: "refs/heads/side", expect: side, to: null }]);
    had = tip;

    if (i % 10 === 0) await collected(`after ${i} pushes of a branch beside main, each branch deleted, gc every 10`);
  }

  await report("end", { clone: await clone() });
}

async function large(git: Git) {
  git.write("main.bin", randomBytes(n << 20));

  const main = git.commit("main");

  git.run("checkout", "-q", "-b", "side");
  git.write("side.bin", randomBytes((n + 1) << 20));

  const side = git.commit("side");

  await repo.receive(git.pack([main, side], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: main }, { name: "refs/heads/side", expect: null, to: side }]);
  await repo.updateRefs([{ name: "refs/heads/side", expect: side, to: null }]);
  await report(`a pack of ${n} MiB live and ${n + 1} MiB dead`);
  await collected("after gc");
}

const git = new Git();

try {
  await repo.init({ defaultBranch: "main" });

  if (scenario === "pushes") await pushes(git);
  else if (scenario === "workspace") await workspace();
  else if (scenario === "amends") await amends(git);
  else if (scenario === "branches") await branches(git);
  else await large(git);
} finally {
  git.remove();
  file.close();
  rmSync(dir, { recursive: true, force: true });
}
