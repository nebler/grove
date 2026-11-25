import { execFileSync } from "node:child_process";
import { gateOf } from "../src/sql.js";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SqliteFile, sqliteFile } from "../../../examples/workspace/sqlite.js";
import { Db } from "../src/db.js";
import { LimitError } from "../src/errors.js";
import { Repository } from "../src/repository.js";
import { fetchMeter } from "../src/meter.js";
import type { Limits } from "../src/seams.js";
import type { Sql } from "../src/sql.js";

const FILES = 10_000;
const COMMITS = 1_000;
const FIRST_TREE_RUNS = 3;
const SAMPLES = 50;
const FORKS = 5;
const SCRATCH_COMMITS = 100;
const ARTIFACTS_LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
const OVER_OBJECTS = 60_000;
const PUSHED_COMMITS = 100;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@b", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@b", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

const dir = mkdtempSync(join(tmpdir(), "workspace-bench-"));
const started = performance.now();
const rows: string[][] = [];
const open: SqliteFile[] = [];
let changedPaths = 0;
let seed = 1;

function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;

  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);

  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}

const below = (n: number) => Math.floor(random() * n);
const WORDS = ["const", "return", "value", "items", "await", "function", "string", "length", "index", "export", "import", "result", "error", "count", "path", "=", "(", ")", "{", "}", ";", "if", "for", "of"];
const POOL = Array.from({ length: 20_000 }, (_, i) => (i % 12 === 11 ? "\n" : `${WORDS[below(WORDS.length)]} `)).join("");

function content(bytes: number, tag: string): string {
  const head = `// ${tag} ${random()}\n`;
  let body = "";

  while (body.length < bytes) body += POOL.slice(below(POOL.length / 2));

  return head + body.slice(0, Math.max(0, bytes - head.length));
}

const pathOf = (i: number) => `src/pkg${i % 50}/mod${Math.floor(i / 50) % 10}/file${i}.ts`;
const sizeOf = (i: number) => (i === 0 ? 4 << 20 : i === 1 ? 3 << 20 : i % 33 === 0 ? 100 << 10 : 1024 + below(7 * 1024));
const smallFile = () => pathOf(2 + below(FILES - 2));

function firstTree() {
  const changes: Record<string, string> = {};

  for (let i = 0; i < FILES; i++) changes[pathOf(i)] = content(sizeOf(i), `file ${i}`);

  return changes;
}

function smallChange(n: number) {
  const changes: Record<string, string> = {};
  const count = 1 + below(5);

  for (let k = 0; k < count; k++) changes[smallFile()] = content(1024 + below(7 * 1024), `change ${n}`);

  changedPaths += Object.keys(changes).length;

  return changes;
}

async function ms<T>(fn: () => Promise<T>): Promise<number> {
  const t = performance.now();

  await fn();

  return performance.now() - t;
}

async function samples<T>(n: number, fn: () => Promise<T>): Promise<number[]> {
  const out: number[] = [];

  for (let i = 0; i < n; i++) out.push(await ms(fn));

  return out;
}

const fixed = (n: number) => (n < 10 ? n.toFixed(2) : n.toFixed(0));

function spread(times: number[]): string {
  const sorted = times.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(middle)] ?? NaN : ((sorted[middle - 1] ?? NaN) + (sorted[middle] ?? NaN)) / 2;

  return `${fixed(median)} ms (${fixed(sorted[0] ?? NaN)} to ${fixed(sorted.at(-1) ?? NaN)}, n=${sorted.length})`;
}

const once = (ms: number) => `${fixed(ms)} ms (n=1)`;
const peakMiB = () => (process.resourceUsage().maxRSS / 1024).toFixed(0);
const mib = (bytes: number) => `${(bytes / 2 ** 20).toFixed(1)} MiB`;

function report(what: string, value: string) {
  rows.push([what, value, `${peakMiB()} MiB`]);
  console.log(`${what}: ${value} (peak RSS ${peakMiB()} MiB)`);
}

async function pages(sql: Sql): Promise<string> {
  const [r] = await sql.execute<{ pages: number; free: number; size: number }>(`SELECT (SELECT page_count FROM pragma_page_count()) AS pages,
    (SELECT freelist_count FROM pragma_freelist_count()) AS free, (SELECT page_size FROM pragma_page_size()) AS size`);

  return `${r?.pages ?? NaN} pages of ${r?.size ?? NaN} bytes, ${r?.free ?? NaN} of them free`;
}

function opened(file: string): Sql {
  const f = sqliteFile(file);

  open.push(f);

  return f.sql;
}

async function workspace(name: string, limits?: Limits): Promise<{ repo: Repository; sql: Sql; file: string }> {
  const file = join(dir, name);
  const sql = opened(file);
  const repo = new Repository(sql, limits ? { limits } : {});

  await repo.init({ defaultBranch: "main" });

  return { repo, sql, file };
}

async function overObjects() {
  const { repo } = await workspace("over.db", ARTIFACTS_LIMITS);
  const many: Record<string, string> = {};

  for (let i = 0; i < OVER_OBJECTS; i++) many[`d${i % 100}/f${i}`] = `${i}\n`;

  const before = peakMiB();
  let refused = "";

  const took = await ms(() => repo.commit({ expect: null, message: "many files", changes: many }).catch((e: Error) => {
    if (!(e instanceof LimitError)) throw e;

    refused = e.message;
  }));

  console.log(JSON.stringify({ took, refused, objects: (await repo.metrics()).objects, before, after: peakMiB() }));
}

function git(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", args, { cwd, env: GIT_ENV, maxBuffer: 1 << 30, input: args[0] === "pack-objects" ? "main\n" : "" });
}

function written(root: string, changes: Record<string, string>) {
  for (const [path, text] of Object.entries(changes)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

async function pushedReads(tree: Record<string, string>) {
  const work = join(dir, "pushed-work");

  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  written(work, tree);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "first tree");

  for (let n = 1; n <= PUSHED_COMMITS; n++) {
    written(work, smallChange(n));
    git(work, "commit", "-q", "-a", "-m", `change ${n}`);
  }

  const pack = git(work, "pack-objects", "--revs", "--stdout", "-q", "--delta-base-offset");
  const commits = git(work, "rev-list", "main").toString().trim().split("\n");
  const tip = commits[0] ?? "";
  const back100 = commits[PUSHED_COMMITS] ?? "";
  const { repo, file } = await workspace("pushed.db");
  const pushed = await ms(() => repo.receive(pack, [{ name: "refs/heads/main", expect: null, to: tip }]));

  report(`push of that first tree and ${PUSHED_COMMITS} commits as git packs them (${mib(pack.length)}, ${commits.length} commits)`, once(pushed));
  report("pushed: database file", `${mib(statSync(file).size)}; ${JSON.stringify(await repo.metrics())}`);
  report("pushed: read a small file by path at the tip, first read", once(await ms(() => repo.read("main", smallFile()))));
  report("pushed: read a small file by path at the tip", spread(await samples(SAMPLES, () => repo.read("main", smallFile()))));
  report(`pushed: read a small file by path, ${PUSHED_COMMITS} commits back`, spread(await samples(SAMPLES, () => repo.read(back100, smallFile()))));
  report("pushed: read the 4 MiB file at the tip", spread(await samples(10, () => repo.read("main", pathOf(0)))));
  report("pushed: list a directory of 20 files", spread(await samples(SAMPLES, () => repo.list("main", `src/pkg${below(50)}/mod${below(10)}`))));
  report("pushed: list the root", spread(await samples(SAMPLES, () => repo.list("main", ""))));
  report("pushed: stat a file", spread(await samples(SAMPLES, () => repo.stat("main", smallFile()))));
  report("pushed: log of 50 commits", spread(await samples(20, () => repo.log("main", { limit: 50 }))));
  report(`pushed: diff of the tip and ${PUSHED_COMMITS} commits back`, spread(await samples(20, () => repo.diff(back100, tip))));
  report("pushed: a commit of 1 to 5 files on top", spread(await samples(20, async () => repo.commit({ message: "on a pushed tree", changes: smallChange(0) }))));
}

async function bench() {
  const tree = firstTree();
  const treeBytes = Object.values(tree).reduce((n, s) => n + s.length, 0);
  const firstTimes: number[] = [];

  report(`the process holding the first tree, before any commit`, mib(treeBytes));

  for (let run = 0; run < FIRST_TREE_RUNS; run++) {
    const { repo } = await workspace(`first-${run}.db`);

    firstTimes.push(await ms(() => repo.commit({ expect: null, message: "first tree", changes: tree })));
  }

  report(`commit a first tree of ${FILES} files, ${mib(treeBytes)}`, spread(firstTimes));

  const { repo, sql, file } = await workspace("bench.db");
  const tips = [(await repo.commit({ expect: null, message: "first tree", changes: tree })).commit];
  const commitTimes: number[] = [];

  changedPaths = 0;

  for (let n = 1; n <= COMMITS; n++) {
    const changes = smallChange(n);
    const expect = tips.at(-1) ?? null;

    commitTimes.push(await ms(async () => tips.push((await repo.commit({ expect, message: `change ${n}`, changes })).commit)));
  }

  report(`files changed a commit, on average over ${COMMITS}`, (changedPaths / COMMITS).toFixed(2));
  report(`a commit of 1 to 5 files, the first 100 of ${COMMITS}`, spread(commitTimes.slice(0, 100)));
  report(`a commit of 1 to 5 files, the last 100 of ${COMMITS}`, spread(commitTimes.slice(-100)));
  report(`a commit of 1 to 5 files, all ${COMMITS}`, spread(commitTimes));

  const tip = tips.at(-1) ?? "";
  const back500 = tips.at(-501) ?? "";
  const back100 = tips.at(-101) ?? "";

  report("read a small file by path at the tip", spread(await samples(SAMPLES, () => repo.read("main", smallFile()))));
  report("read a small file by path, 500 commits back", spread(await samples(SAMPLES, () => repo.read(back500, smallFile()))));
  report("read the 4 MiB file at the tip", spread(await samples(10, () => repo.read("main", pathOf(0)))));
  report("list a directory of 20 files", spread(await samples(SAMPLES, () => repo.list("main", `src/pkg${below(50)}/mod${below(10)}`))));
  report("list the root", spread(await samples(SAMPLES, () => repo.list("main", ""))));
  report("stat a file", spread(await samples(SAMPLES, () => repo.stat("main", smallFile()))));
  report("log of 50 commits", spread(await samples(20, () => repo.log("main", { limit: 50 }))));
  report("log of 50 commits, 500 back (offset)", spread(await samples(20, () => repo.log("main", { limit: 50, offset: 500 }))));

  const changed = (await repo.diff(back100, tip)).length;

  report(`diff of the tip and 100 commits back (${changed} paths)`, spread(await samples(20, () => repo.diff(back100, tip))));

  const history = await new Db(gateOf(sql), fetchMeter()).ancestors([tip]);

  report(`Db.ancestors of the tip, one query (${history.length} ids)`, spread(await samples(20, () => new Db(gateOf(sql), fetchMeter()).ancestors([tip]))));

  const cloneTimes: number[] = [];
  const cpStartTimes: number[] = [];
  const copyTimes: number[] = [];
  const vacuumIntoTimes: number[] = [];
  const forkFirst: number[] = [];
  const originalFirst: number[] = [];
  const empty = join(dir, "empty");

  copyFileSync("/dev/null", empty);

  for (let f = 0; f < FORKS; f++) {
    const cloned = join(dir, `fork-${f}.db`);
    const copied = join(dir, `copy-${f}.db`);
    const vacuumed = join(dir, `vacuumed-${f}.db`);
    const cp = process.platform === "darwin" ? "-c" : "--reflink=auto";

    cpStartTimes.push(await ms(async () => execFileSync("cp", [cp, empty, `${empty}-${f}`])));
    cloneTimes.push(await ms(async () => execFileSync("cp", [cp, file, cloned])));
    copyTimes.push(await ms(async () => copyFileSync(file, copied)));
    vacuumIntoTimes.push(await ms(() => sql.execute("VACUUM INTO ?", vacuumed)));
    rmSync(copied);
    rmSync(vacuumed);

    const fork = new Repository(opened(cloned));
    const base = tips.at(-1) ?? null;

    forkFirst.push(await ms(() => fork.commit({ expect: base, message: `fork ${f}`, changes: smallChange(f) })));
    originalFirst.push(await ms(async () => tips.push((await repo.commit({ expect: base, message: `after fork ${f}`, changes: smallChange(f) })).commit)));
  }

  report(`fork: clone the database file (${mib(statSync(file).size)}) with cp, copy-on-write`, spread(cloneTimes));
  report("fork: cp of an empty file (starting cp)", spread(cpStartTimes));
  report("fork: copy the database file with copyFileSync", spread(copyTimes));
  report("fork: VACUUM INTO a new file", spread(vacuumIntoTimes));
  report("fork: the first commit on the clone", spread(forkFirst));
  report("fork: the next commit on the original", spread(originalFirst));
  report("database file at the end", `${mib(statSync(file).size)}, ${await pages(sql)}`);
  report("objects stored", JSON.stringify(await repo.metrics()));

  const scratch = await repo.updateRefs([{ name: "refs/heads/scratch", expect: null, to: tips.at(-1) ?? "" }]);
  let at = scratch.moved[0]?.to ?? null;

  for (let n = 0; n < SCRATCH_COMMITS; n++) at = (await repo.commit({ branch: "scratch", expect: at, message: `scratch ${n}`, changes: smallChange(n) })).commit;

  const before = statSync(file).size;

  await repo.updateRefs([{ name: "refs/heads/scratch", expect: at, to: null }]);

  const gc = await repo.gc();

  if (!("ms" in gc)) throw new Error(`gc was deferred: ${gc.deferred}`);

  report(`gc after deleting a branch of ${SCRATCH_COMMITS} commits`, `${once(gc.ms)}, ${gc.deleted} objects deleted; file ${mib(before)} before, ${mib(statSync(file).size)} after, ${await pages(sql)}`);

  const vacuum = await ms(() => sql.execute("VACUUM"));

  report("VACUUM after that gc (outside the store)", `${once(vacuum)}; file ${mib(statSync(file).size)}`);

  await pushedReads(tree);

  const over = JSON.parse(execFileSync(process.execPath, [...process.execArgv, process.argv[1] ?? "", "over"], { encoding: "utf8" }));

  report(`a commit of ${OVER_OBJECTS} files under Artifacts' limits (50,000 objects a push), in its own process`,
    `${over.refused ? `refused (${String(over.refused)})` : "accepted"}, ${once(Number(over.took))}, ${Number(over.objects)} objects stored; that process's peak RSS ${String(over.before)} MiB before the commit, ${String(over.after)} MiB after`);

  console.log(`\n| what | figure (a timing says its statistic) | peak RSS so far |\n|---|---|---|`);

  for (const [what, value, rss] of rows) console.log(`| ${what} | ${value} | ${rss} |`);

  console.log(`\nNode ${process.version}; ${((performance.now() - started) / 1000).toFixed(0)} s in all`);
}

try {
  await (process.argv[2] === "over" ? overObjects() : bench());
} finally {
  for (const f of open) f.close();

  rmSync(dir, { recursive: true, force: true });
}
