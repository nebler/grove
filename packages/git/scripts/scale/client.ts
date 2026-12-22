import { spawn } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { Agent, request } from "node:http";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Metrics } from "./report.js";
import { type FileAt, GIT_ENV, MAIN, type Push, type Workload, git, tipsAfter } from "./workload.js";

const NO_OID = "0".repeat(40);
const PROBE_EVERY_MS = 50;
const GC_HEAD_START_MS = 5;
const MOST_COLLECTIONS = 20;
const LEAST_PUSHES = 20;

export interface System {
  name: string;
  kind: "grove" | "git";
  root: string;
}

export interface Run {
  system: string;
  repeat: number;
  metrics: Metrics;
  failures: string[];
  pushMs: number[];
  pushStatements: number[];
  collections: { ms: number; statements: number }[];
}

interface Outcome<T> {
  ms: number;
  statements: number;
  value?: T;
  error?: string;
}

const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;

export function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);

  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? 0;
}

class Client {
  readonly #agent = new Agent({ keepAlive: true });
  readonly #origin: string;
  readonly url: string;
  readonly #name: string;

  constructor(origin: string, name: string) {
    this.#origin = origin;
    this.#name = name;
    this.url = `${origin}/${name}.git`;
  }

  send(path: string, method: "GET" | "POST", headers: Record<string, string> = {}, body?: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const req = request(`${this.#origin}/${this.#name}.git/${path}`, { method, agent: this.#agent, headers }, (res) => {
        const parts: Buffer[] = [];

        res.on("data", (part: Buffer) => parts.push(part));
        res.on("error", reject);
        res.on("end", () => {
          const answer = Buffer.concat(parts);

          if (res.statusCode === 200) resolve(answer);
          else reject(new Error(`${path}: ${res.statusCode} ${answer.toString("utf8", 0, 200)}`));
        });
      });

      req.on("error", reject);
      req.end(body);
    });
  }

  async bench<T>(op: string, query: Record<string, string> = {}): Promise<T> {
    // SAFETY: server.ts answers each operation with the type its caller names.
    return JSON.parse((await this.send(`bench/${op}?${new URLSearchParams(query)}`, "GET")).toString()) as T;
  }

  read({ commit, path }: FileAt): Promise<Outcome<number>> {
    return this.bench("read", { commit, path });
  }

  async push({ ref, from, to, pack }: Push): Promise<number> {
    const body = Buffer.concat([Buffer.from(`${pkt(`${from ?? NO_OID} ${to} ${ref}\0report-status ofs-delta\n`)}0000`), readFileSync(pack)]);
    const t = performance.now();

    await this.send("info/refs?service=git-receive-pack", "GET");

    const report = (await this.send("git-receive-pack", "POST", { "content-type": "application/x-git-receive-pack-request", "content-length": String(body.length) }, body)).toString();
    const ms = performance.now() - t;

    if (!report.includes("unpack ok") || !report.includes(`ok ${ref}`)) throw new Error(`push to ${ref} was refused: ${report.slice(0, 200)}`);

    return ms;
  }

  close() {
    this.#agent.destroy();
  }
}

async function objectsOf(repository: string, tips: string[]): Promise<string> {
  const listed = await git("-C", repository, "rev-list", "--objects", "--no-object-names", ...new Set(tips));

  return listed.trim().split("\n").sort().join("\n");
}

class Drive {
  readonly #client: Client;
  readonly #workload: Workload;
  readonly #dir: string;
  readonly #metrics: Metrics = {};
  readonly #failures: string[] = [];
  readonly #pushMs: number[] = [];
  readonly #pushStatements: number[] = [];
  readonly #collections: Outcome<{ again: boolean }>[] = [];
  readonly #isGrove: boolean;
  #pushed = 0;

  constructor(client: Client, workload: Workload, dir: string, isGrove: boolean) {
    this.#client = client;
    this.#workload = workload;
    this.#dir = dir;
    this.#isGrove = isGrove;
  }

  #put(name: keyof Metrics, value: number) {
    this.#metrics[name] = value;
  }

  #putStatements(name: keyof Metrics, value: number) {
    if (this.#isGrove) this.#put(name, value);
  }

  async #attempt(what: string, work: () => Promise<void>) {
    try {
      await work();
    } catch (e) {
      this.#failures.push(`${what}: ${(e instanceof Error ? e.message : String(e)).trim().slice(-200)}`);
    }
  }

  async #remembered(name: keyof Metrics, work: () => Promise<void>) {
    await this.#client.bench("memory-open");
    await work();
    this.#put(name, await this.#client.bench<number>("memory-close"));
  }

  async #next(): Promise<number> {
    const push = this.#workload.pushes[this.#pushed];

    if (push === undefined) throw new Error("the workload has no push left");

    const ms = await this.#client.push(push);

    this.#pushed++;

    return ms;
  }

  async #statementsSince(): Promise<number> {
    return (await this.#client.bench<{ statements: number }[]>("requests")).reduce((sum, r) => sum + r.statements, 0);
  }

  async pushes() {
    await this.#remembered("importMiB", async () => this.#put("importMs", await this.#next()));
    await this.#statementsSince();

    const after = async () => {
      while (this.#pushed < this.#workload.measured) this.#pushMs.push(await this.#next());
    };

    if (this.#isGrove) await this.#remembered("pushMiB", after);
    else await after();

    const requests = await this.#client.bench<{ statements: number }[]>("requests");

    for (let i = 0; i + 1 < requests.length; i += 2) this.#pushStatements.push((requests[i]?.statements ?? 0) + (requests[i + 1]?.statements ?? 0));

    const tenth = Math.min(this.#pushMs.length, Math.max(LEAST_PUSHES, Math.floor(this.#pushMs.length / 10)));
    const [first, last] = [this.#pushMs.slice(0, tenth), this.#pushMs.slice(-tenth)];

    this.#put("firstPushP50", quantile(first, 0.5));
    this.#put("firstPushP95", quantile(first, 0.95));
    this.#put("firstPushMax", quantile(first, 1));
    this.#put("lastPushP50", quantile(last, 0.5));
    this.#put("lastPushP95", quantile(last, 0.95));
    this.#put("lastPushMax", quantile(last, 1));
    this.#put("pushGrowth", quantile(last, 0.5) / quantile(first, 0.5));
    this.#putStatements("firstPushStatements", quantile(this.#pushStatements.slice(0, tenth), 0.5));
    this.#putStatements("lastPushStatements", quantile(this.#pushStatements.slice(-tenth), 0.5));
  }

  #tipFiles(): FileAt[] {
    const commit = tipsAfter(this.#workload.pushes, this.#pushed).get(MAIN) ?? "";

    return this.#workload.paths.map((path) => ({ commit, path }));
  }

  tipReads(ms: keyof Metrics, statements: keyof Metrics) {
    return this.#reads(this.#tipFiles(), ms, statements);
  }

  oldReads(ms: keyof Metrics, statements: keyof Metrics) {
    return this.#reads(this.#workload.old, ms, statements);
  }

  async #reads(files: FileAt[], ms: keyof Metrics, statements: keyof Metrics) {
    if (!files.length) return;

    await this.#attempt(ms, async () => {
      const outcomes: Outcome<number>[] = [];

      for (const file of files) {
        await this.#client.bench("restart");

        const outcome = await this.#client.read(file);

        if (outcome.error !== undefined) throw new Error(`${file.path} at ${file.commit.slice(0, 8)}: ${outcome.error}`);

        outcomes.push(outcome);
      }

      this.#put(ms, quantile(outcomes.map((o) => o.ms), 0.5));
      this.#putStatements(statements, quantile(outcomes.map((o) => o.statements), 0.5));
    });
  }

  async stored(name: keyof Metrics) {
    this.#put(name, await this.#client.bench<number>("stored") / 2 ** 20);
  }

  async clone(names: { ms: keyof Metrics; statements: keyof Metrics; memory: keyof Metrics }, verify: boolean) {
    const to = join(this.#dir, "clone.git");

    await this.#attempt(names.ms, async () => {
      await this.#client.bench("restart");
      await this.#statementsSince();
      await this.#remembered(names.memory, async () => {
        const t = performance.now();

        await git("clone", "-q", "--mirror", this.#client.url, to);
        this.#put(names.ms, performance.now() - t);
      });
      this.#putStatements(names.statements, await this.#statementsSince());
      await this.#check(to, verify);
    });
    rmSync(to, { recursive: true, force: true });
  }

  async #check(repository: string, verify: boolean) {
    const tips = tipsAfter(this.#workload.pushes, this.#pushed);
    const refs = (await git("-C", repository, "for-each-ref", "--format=%(refname) %(objectname)")).trim().split("\n");

    if (refs.sort().join("\n") !== [...tips].map(([ref, oid]) => `${ref} ${oid}`).sort().join("\n")) throw new Error("the refs differ from the ones pushed");

    if (!verify) return;

    await git("-C", repository, "fsck", "--full", "--no-dangling");

    if (await objectsOf(repository, [...tips.values()]) !== await objectsOf(this.#workload.source, [...tips.values()])) throw new Error("the objects differ from the ones pushed");
  }

  async fetch(verify: boolean) {
    const to = join(this.#dir, "behind.git");

    await this.#attempt("fetchMs", async () => {
      cpSync(this.#workload.behind, to, { recursive: true });
      await this.#client.bench("restart");
      await this.#statementsSince();

      const t = performance.now();

      await git("-C", to, "fetch", "-q", this.#client.url, "+refs/*:refs/*");
      this.#put("fetchMs", performance.now() - t);
      this.#putStatements("fetchStatements", await this.#statementsSince());
      await this.#check(to, verify);
    });
    rmSync(to, { recursive: true, force: true });
  }

  async #collect() {
    for (let again = true, i = 0; again && i < MOST_COLLECTIONS; i++) {
      const outcome = await this.#client.bench<Outcome<{ again: boolean }>>("collect");

      if (outcome.error !== undefined) throw new Error(outcome.error);

      this.#collections.push(outcome);
      again = outcome.value?.again ?? false;
    }
  }

  async collectUnderLoad() {
    const until = this.#pushed + this.#workload.during;
    const pushWaits: number[] = [];
    const readWaits: Promise<number>[] = [];
    let collecting = true;

    const probePushes = async () => {
      while (collecting && this.#pushed < until) {
        pushWaits.push(await this.#next());
        await sleep(PROBE_EVERY_MS);
      }
    };

    const probeReads = async (file: FileAt) => {
      while (collecting) {
        const t = performance.now();

        readWaits.push(this.#client.read(file).then(() => performance.now() - t));
        await sleep(PROBE_EVERY_MS);
      }
    };

    await this.#attempt("gcMs", async () => {
      const [file] = this.#tipFiles();

      await this.#remembered("gcMiB", async () => {
        const collected = this.#collect().finally(() => { collecting = false; });

        await sleep(GC_HEAD_START_MS);
        await Promise.all([collected, probePushes(), file === undefined ? undefined : probeReads(file)]);
      });

      const waits = await Promise.all(readWaits);

      this.#put("gcMs", this.#collections.reduce((sum, c) => sum + c.ms, 0));
      this.#put("gcRuns", this.#collections.length);
      this.#put("gcLongestMs", Math.max(...this.#collections.map((c) => c.ms)));

      if (pushWaits.length) this.#put("gcPushWait", Math.max(...pushWaits));

      if (waits.length) this.#put("gcReadWait", Math.max(...waits));

      this.#putStatements("gcStatements", this.#collections.reduce((sum, c) => sum + c.statements, 0));
    });
  }

  async collectAgain() {
    while (this.#pushed < this.#workload.pushes.length) await this.#next();

    await this.#attempt("gcAgainMs", async () => {
      const before = this.#collections.length;

      await this.#collect();

      const again = this.#collections.slice(before);

      this.#put("gcAgainMs", again.reduce((sum, c) => sum + c.ms, 0));
      this.#putStatements("gcAgainStatements", again.reduce((sum, c) => sum + c.statements, 0));
    });
  }

  result(system: string, repeat: number): Run {
    return {
      system, repeat, metrics: this.#metrics, failures: this.#failures, pushMs: this.#pushMs, pushStatements: this.#pushStatements,
      collections: this.#collections.map(({ ms, statements }) => ({ ms, statements })),
    };
  }
}

async function warmUp(origin: string, workload: Workload, dir: string) {
  const client = new Client(origin, "warm");
  const drive = new Drive(client, workload, dir, true);

  await drive.pushes();
  await drive.tipReads("tipReadMs", "tipReadStatements");
  await drive.clone({ ms: "cloneMs", statements: "cloneStatements", memory: "cloneMiB" }, false);
  await drive.collectUnderLoad();
  client.close();

  const { failures } = drive.result("", 0);

  if (failures.length) throw new Error(`the warm-up failed: ${failures.join("; ")}`);
}

export async function runOnce(system: System, repeat: number, workload: Workload, warm: Workload, dir: string, roundTripMs: number): Promise<Run> {
  const isGrove = system.kind === "grove";
  const script = join(system.root, "packages/git/scripts/scale/server.ts");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", script, system.kind, dir, String(roundTripMs)], { cwd: system.root, stdio: ["pipe", "pipe", "inherit"], env: { ...GIT_ENV, TMPDIR: dir } });
  const lines = createInterface(child.stdout);
  const port = await Promise.race([new Promise<string>((resolve) => lines.once("line", resolve)), new Promise<never>((_, reject) => child.once("exit", (code) => reject(new Error(`the server of ${system.name} exited with ${code}`))))]);
  const origin = `http://127.0.0.1:${port}`;

  try {
    if (isGrove) await warmUp(origin, warm, dir);

    const client = new Client(origin, "main");
    const drive = new Drive(client, workload, dir, isGrove);
    const verify = repeat === 1;

    await drive.pushes();
    await drive.stored("storedMiB");
    await drive.tipReads("tipReadMs", "tipReadStatements");
    await drive.oldReads("oldReadMs", "oldReadStatements");
    await drive.clone({ ms: "cloneMs", statements: "cloneStatements", memory: "cloneMiB" }, verify);
    await drive.fetch(verify);
    await drive.collectUnderLoad();
    await drive.stored("gcStoredMiB");
    await drive.tipReads("gcTipReadMs", "gcTipReadStatements");
    await drive.oldReads("gcOldReadMs", "gcOldReadStatements");
    await drive.clone({ ms: "gcCloneMs", statements: "gcCloneStatements", memory: "gcCloneMiB" }, verify);
    await drive.collectAgain();
    client.close();

    return drive.result(system.name, repeat);
  } finally {
    child.stdin.end();

    if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));

    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}
