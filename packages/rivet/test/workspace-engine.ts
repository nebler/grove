import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import type { Registry } from "../src/registry.js";
import type { Engine } from "../src/start.js";
import { type WorkspaceClient, workspaceClient } from "../src/workspace-client.js";
import { freePort } from "./engine-port.js";
import { processDir } from "./process-dir.js";

const START = fileURLToPath(new URL("../src/start.ts", import.meta.url));
export const BIG_BYTES = 20 << 20;
export const WHEN = { seconds: 1_700_000_000, offset: 0 };
export const WHO = { name: "t", email: "t@t" };
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" };

export const run = promisify(execFile);
export const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "buffer", maxBuffer: 4 * BIG_BYTES })).stdout;
export const gitLine = async (cwd: string, ...args: string[]) => (await git(cwd, ...args)).toString().trim();

export type Client = ReturnType<typeof createClient<Registry>>;

interface Running {
  blockCache: string;
  port: number;
  engine: Engine;
  client: Client;
  recovery: Promise<unknown[]>;
  stopped: Promise<unknown[]>;
  stop(): Promise<void>;
}

const GROVE = `
  const { startGrove } = await import(${JSON.stringify(START)});
  const grove = await startGrove(undefined, 0, "127.0.0.1");
  console.log("block cache " + process.env.RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES);
  console.log("started " + grove.port + " " + JSON.stringify(grove.engine));
  process.stdin.resume();
  process.stdin.on("end", async () => { await grove.close(); process.exit(0); });
`;

export const dir = processDir("grove-workspace-engine-");
let enginePort = 0;
let running: Running | null = null;

const PROBE = `await import(${JSON.stringify(new URL("./engine-probe.ts", import.meta.url))});`;

type Probe = `refs/heads/${string}` | "chunks" | "recovery" | "packLive" | "deleteEntriesAt" | "packsGoing" | "watchPacks";

async function startGroveProcess(probe?: Probe): Promise<Running> {
  const script = probe === undefined ? GROVE : PROBE + GROVE;

  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    stdio: ["pipe", "pipe", "ignore", "ipc"],
    env: { ...process.env, GROVE_TEST_PROBE: probe, RIVET_ENDPOINT: "", RIVETKIT_STORAGE_PATH: join(dir, "engine"), RIVET_RUN_ENGINE_PORT: String(enginePort), RIVET_RUN_SERVICES: "0" },
  });

  const { stdin, stdout } = child;

  assert.ok(stdin && stdout);

  const exited = once(child, "exit");
  const snapshots: unknown[] = [];
  const recovery = Promise.withResolvers<unknown[]>();

  child.on("message", (snapshot) => {
    if (snapshots.length === 2) return;

    snapshots.push(snapshot);

    if (snapshots.length === 2) recovery.resolve(snapshots);
  });

  const [blockCache = "", port = "", printed = ""] = await new Promise<string[]>((started, failed) => {
    let out = "";

    stdout.on("data", (d: Buffer) => {
      out += d.toString();

      const line = /^block cache (\S+)\nstarted (\d+) (\{.*\})$/m.exec(out);

      if (line) started(line.slice(1));
    });
    void exited.then(() => failed(new Error(`grove exited before it started: ${out}`)));
  });

  // SAFETY: the child prints startGrove's Engine as JSON.
  const engine = JSON.parse(printed) as Engine;
  const client = createClient<Registry>(engine);

  return {
    blockCache,
    port: Number(port),
    engine,
    client,
    recovery: recovery.promise,
    stopped: exited,
    stop: async () => {
      await client.dispose();
      stdin.end();
      await exited;
    },
  };
}

export const engineRunning = (): Running => {
  assert.ok(running);

  return running;
};

export const grove = (): Client => engineRunning().client;

let workspaces = 0;
export const clientOf = (name: string) => workspaceClient(grove().workspace.get([name]));

export function workspace(name = `ws-${++workspaces}`) {
  const handle = grove().workspace.getOrCreate([name]);

  return { name, handle, client: workspaceClient(handle) };
}

export const outcome = (p: Promise<unknown>) => p.then(() => "landed", (e: Error) => (RivetError.isRivetError(e) ? `${e.group}.${e.code}: ${e.message}` : `${e.constructor.name}: ${e.message}`));

export async function gitCommit(repo: string, files: Record<string, Buffer | string | null>, message: string, executable: string[] = []) {
  for (const [path, bytes] of Object.entries(files)) {
    if (bytes === null) await unlink(join(repo, path));
    else {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), bytes, { mode: executable.includes(path) ? 0o755 : 0o644 });
    }
  }

  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", message);

  return gitLine(repo, "rev-parse", "HEAD");
}

export async function gitRepo(name: string) {
  const repo = join(dir, name);

  await git(dir, "init", "-q", "-b", "main", repo);

  return repo;
}

after(async () => {
  try {
    await running?.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

export async function twoCommits(client: WorkspaceClient) {
  const first = await client.commit({ expect: null, message: "start", author: WHO, committer: WHO, time: WHEN, changes: { "a.txt": "a\n", "dir/b.txt": "b\n" }, bytes: {} });
  const second = await client.commit({ expect: first.commit, message: "next", author: WHO, committer: WHO, time: WHEN, changes: { "a.txt": "A\n", "dir/b.txt": null }, bytes: { "c.bin": "AID/" } });

  return [first.commit, second.commit];
}

export async function restart(probe?: Probe) {
  await running?.stop();
  running = null;

  if (enginePort !== 0) {
    running = await startGroveProcess(probe);

    return;
  }

  for (let tries = 1; running === null; tries++) {
    enginePort = await freePort();
    running = await startGroveProcess(probe).catch((e: Error) => {
      if (tries === 3) throw e;

      return null;
    });
  }
}

async function confirmCrash() {
  const host = engineRunning();

  assert.deepEqual(await Promise.race([host.stopped, setTimeout(30_000, "no crash", { ref: false })]), [null, "SIGKILL"]);
  await host.client.dispose();
  running = null;
}

export async function interrupted(write: Promise<unknown>, onRestart?: Probe) {
  const finished = outcome(write);

  await confirmCrash();
  await restart(onRestart);
  await finished;
}

function stopGitGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ESRCH")) throw e;
  }
}

export async function interruptedPush(cwd: string, remote: string, refs: string[], onRestart: Probe) {
  const client = spawn("git", ["push", "-q", remote, ...refs], {
    cwd, env: { ...process.env, ...GIT_ENV }, detached: true, stdio: "ignore",
  });

  await once(client, "spawn");

  const closed = once(client, "close");

  try {
    await confirmCrash();
  } finally {
    await Promise.race([closed, setTimeout(500, undefined, { ref: false })]);

    if (client.pid && client.exitCode === null && client.signalCode === null) stopGitGroup(client.pid);
    await closed;
  }

  await restart(onRestart);
}

export async function crashRepo(name: string) {
  const { token, id } = await grove().namespace.getOrCreate(["crashes"]).create(name);

  return {
    repo: () => grove().repo.get(["crashes", id]),
    remote: () => `http://x:${token}@127.0.0.1:${engineRunning().port}/crashes/${name}.git`,
  };
}

export async function verifiedClone(remote: string, name: string) {
  const path = join(dir, name);

  await git(dir, "clone", "-q", remote, path);

  return { tip: await gitLine(path, "rev-parse", "HEAD"), fsck: await gitLine(path, "fsck", "--full", "--strict") };
}

export const recoveredPacks = () => Promise.race([engineRunning().recovery, setTimeout(15_000, "no cleanup", { ref: false })]);
