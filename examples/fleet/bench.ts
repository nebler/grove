import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FleetMetrics } from "grove-fleet";
import { gitProxy } from "./git-proxy.js";
import { engineHost } from "./harness.js";
import { code, sampleFiles } from "./sample.js";

const [mode = "fleet", count = "1000"] = process.argv.slice(2);
const N = Number(count);
const SAMPLES = 15;
const shared = mode === "fleet" || mode === "copy";
const TOGETHER = 10;
const run = promisify(execFile);
const git = async (...args: string[]) => (await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();

const nameOf = (i: number) => `r${String(i).padStart(5, "0")}`;
const host = await engineHost();
const env = { SLEEP_MS: "600000", RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES: "1024" };
let running = await host.start(env);
let proxy = await gitProxy(running.engine);
const fleet = () => running.client.fleet.getOrCreate(["main"]);
const urlOf = (i: number) => (shared ? `${proxy.url}/fleet/main/${nameOf(i)}.git` : `${proxy.url}/single/${nameOf(i)}/x.git`);
const began = performance.now();

type Figure = string | number | boolean | FleetMetrics | { host: number; engine: number } | { median: number; max: number };

function record(name: string, value: Figure) {
  console.log(`${((performance.now() - began) / 1000).toFixed(1)}s ${name} ${JSON.stringify(value)}`);
}

record("mode", mode);

record("repos", N);

record("templateFiles", Object.keys(sampleFiles()).length);

async function pool(n: number, width: number, step: (i: number) => Promise<void>) {
  let next = 0;

  await Promise.all(Array.from({ length: width }, async () => {
    while (next < n) await step(next++);
  }));
}

async function timed(step: () => Promise<void>): Promise<number> {
  const start = performance.now();

  await step();

  return performance.now() - start;
}

const ms = (n: number) => Math.round(n * 10) / 10;

function middle(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);

  return { median: ms(sorted[sorted.length >> 1] ?? 0), max: ms(sorted.at(-1) ?? 0) };
}

async function memoryMiB() {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,command="]);
  const all = stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l)).flatMap((m) => (m ? [{ pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]), command: m[4] ?? "" }] : []));
  const mine = new Set([process.pid]);

  for (let grew = true; grew;) {
    grew = false;

    for (const p of all) if (mine.has(p.ppid) && !mine.has(p.pid)) grew = Boolean(mine.add(p.pid));
  }

  const of = (match: (c: string) => boolean) => Math.round(all.filter((p) => p.pid !== process.pid && mine.has(p.pid) && match(p.command)).reduce((n, p) => n + p.rss, 0) / 1024);

  return { host: of((c) => c.includes("host.ts")), engine: of((c) => c.includes("rivet-engine")) };
}

async function storedBytes() {
  const { stdout } = await run("du", ["-k", "-d", "4", join(host.dir, "engine")]);

  return Object.fromEntries(stdout.trim().split("\n").map((l) => l.split("\t")).map(([kb, path = ""]) => [path.slice(host.dir.length), Number(kb)]));
}

record("memoryEmpty", await memoryMiB());

record("storedEmpty", JSON.stringify(await storedBytes()));

const templateId = async () => {
  const template = running.client.single.getOrCreate(["template"]);

  await template.seedTemplate();

  return template.resolve();
};

const source = mode === "fork" ? await templateId() : "";

if (mode === "copy") await fleet().seedTemplate("template");

async function forked(i: number) {
  for (;;) {
    try {
      return await running.client.single.fork(source, { key: [nameOf(i)] });
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "overloaded")) throw e;

      retriedForks++;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

let retriedForks = 0;

async function seed(i: number): Promise<void> {
  if (mode === "fleet") await fleet().seedSample(nameOf(i), i);
  else if (mode === "copy") await fleet().copySample(nameOf(i), i);
  else if (mode === "fork") await (await forked(i)).editSample(i);
  else await running.client.single.getOrCreate([nameOf(i)]).seedSample(i);
}

record("seedSeconds", ms(await timed(() => pool(N, 8, seed)) / 1000));

if (mode === "fork") record("retriedForks", retriedForks);

record("storedSeeded", JSON.stringify(await storedBytes()));

record("memoryAwake", await memoryMiB());

async function samples(count: number, step: (i: number) => Promise<void>): Promise<number[]> {
  const times: number[] = [];

  for (let i = 0; i < count; i++) times.push(await timed(() => step(i)));

  return times;
}

if (shared) {
  const metrics = await fleet().metrics();
  const id = await fleet().idOf(nameOf(0), "src/main.tsx") ?? "";

  record("kbPerRepo", ms(metrics.databaseBytes / N / 1024));
  record("metrics", metrics);
  record("reposFound", (await fleet().everHeld(id)).length);
  record("findFileMs", middle(await samples(SAMPLES, async () => void (await fleet().everHeld(id)))));
} else record("kbPerRepo", ms((await running.client.single.get([nameOf(0)]).databaseBytes()) / 1024));

const cloned = async (i: number, to: string) => void (await git("clone", "-q", urlOf(i), join(host.dir, to)));

record("cloneMs", middle(await samples(SAMPLES, (i) => cloned(i, `alone${i}`))));

const change = async (i: number, clone: string) => {
  await writeFile(join(host.dir, clone, "src/App.tsx"), code(900_000 + i, 100));
  await git("-C", join(host.dir, clone), "commit", "-qam", "change");
};

const pushed = async (clone: string) => void (await git("-C", join(host.dir, clone), "push", "-q", "origin", "HEAD:main"));
const pushes: number[] = [];

for (let i = 0; i < SAMPLES; i++) {
  await change(i, `alone${i}`);
  pushes.push(await timed(() => pushed(`alone${i}`)));
}

record("pushMs", middle(pushes));

const each = Array.from({ length: TOGETHER }, (_, i) => i + 100);

record("tenClonesAtOnceMs", middle(await Promise.all(each.map((i) => timed(() => cloned(i, `many${i}`))))));

await Promise.all(each.map((i) => change(i, `many${i}`)));

record("tenPushesAtOnceMs", middle(await Promise.all(each.map((i) => timed(() => pushed(`many${i}`))))));

record("memoryEnd", await memoryMiB());

const commitsAlone: number[] = [];

for (let i = 0; i < SAMPLES; i++) {
  const [name, message, path] = [nameOf(200 + i), "one more", "src/pages/Last.tsx"];
  const input = async () => ({ expect: await git("ls-remote", urlOf(200 + i), "refs/heads/main").then((l) => l.slice(0, 40)), message, files: { [path]: code(i, 60) } });
  const made = await input();

  commitsAlone.push(await timed(async () => void (await (shared ? fleet().commit(name, made) : running.client.single.get([name]).commit(made)))));
}

record("commitMs", middle(commitsAlone));

if (shared) {
  const removals: number[] = [];

  for (let i = N - 10; i < N; i++) removals.push(await timed(() => fleet().remove(nameOf(i))));

  record("removeMs", middle(removals));
}

proxy.close();

await running.stop();

record("storedStopped", JSON.stringify(await storedBytes()));

running = await host.start(env);

proxy = await gitProxy(running.engine);

record("cloneAfterRestartMs", ms(await timed(() => cloned(20, "cold1"))));

record("nextCloneAfterRestartMs", ms(await timed(() => cloned(21, "cold2"))));

await git("-C", join(host.dir, "cold1"), "fsck", "--full", "--strict");

const tips = await Promise.all(each.map(async (i) => (await git("ls-remote", urlOf(i), "refs/heads/main")).slice(0, 40) === await git("-C", join(host.dir, `many${i}`), "rev-parse", "HEAD")));

record("pushesThatSurvivedTheRestart", tips.filter(Boolean).length);

const beforeOpening = await memoryMiB();
const opened = Math.min(N, 290);

record("openSeconds", ms(await timed(() => pool(opened, 8, async (i) => void (await (shared ? fleet().read(nameOf(i), "src/main.tsx") : running.client.single.get([nameOf(i)]).read("src/main.tsx"))))) / 1000));

const afterOpening = await memoryMiB();

record("memoryBeforeOpening", beforeOpening);

record("memoryAfterOpening", afterOpening);

proxy.close();

await running.stop();

record("storedEnd", JSON.stringify(await storedBytes()));

await host.remove();
