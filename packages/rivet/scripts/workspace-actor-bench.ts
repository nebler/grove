import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { LIMITS } from "grove-artifacts";
import { type CommitInput, Repository } from "grove-store";
import { createClient } from "rivetkit/client";
import { type SqliteFile, sqliteFile } from "../../../examples/workspace/sqlite.js";
import { FILES, below, firstTree, pathOf, smallChange, smallFile } from "../../store/scripts/workspace-data.js";
import { spied } from "../../store/test/sqlite.js";
import { destroyActor, workspacesOfRun } from "../../../demo/workspace/engine-actors.js";
import { type Registry, type WorkspaceRegistry, forkWorkspace, workspaceClient } from "../src/registry.js";
import { encodeWireCommit } from "../src/wire-commit.js";

const COMMITS = 1_000;
const FIRST_TREE_RUNS = 3;
const FORKS = 5;
const COLD_SAMPLES = 3;
const IDLE_MS = 35_000;
const ORDINARY_SIZE_DIVISOR = 8;

type Workspace = Pick<Repository, "commit" | "read" | "stat" | "list" | "log" | "diff">;

interface Counters {
  statements: number;
  requestBytes: number;
  responseBytes: number;
}

interface Host {
  kind: "repository" | "workspace" | "sqlite";
  counters: Counters;
  create(name: string): Promise<Workspace>;
  fork(source: string, name: string): Promise<Workspace>;
  idle(): Promise<void>;
  reopen(name: string): Workspace;
  close(): Promise<void>;
}

function workspaceHost(): Host {
  const engine = { endpoint: process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420", namespace: "default", token: "default" };
  const client = createClient<WorkspaceRegistry>(engine);
  const run = `workspace-bench-${randomUUID()}`;
  const key = (name: string) => `${run}-${name}`;

  function opened(name: string, create: boolean) {
    const handle = create ? client.workspace.getOrCreate([key(name)]) : client.workspace.get([key(name)]);
    const ws = workspaceClient(handle);

    return { ...ws, commit: (input: CommitInput) => ws.commit(encodeWireCommit(input)) };
  }

  return {
    kind: "workspace",
    counters: { statements: 0, requestBytes: 0, responseBytes: 0 },
    create: async (name) => {
      const ws = opened(name, true);

      await ws.branches();

      return ws;
    },
    fork: async (source, name) => {
      await forkWorkspace(client.workspace, key(source), key(name));

      return opened(name, false);
    },
    idle: () => setTimeout(IDLE_MS),
    reopen: (name) => opened(name, false),
    close: async () => {
      try {
        for (const actor of (await workspacesOfRun(engine, run)).reverse()) await destroyActor(engine, actor.id);
      } finally {
        await client.dispose();
      }
    },
  };
}

function actorHost(): Host {
  const counters: Counters = { statements: 0, requestBytes: 0, responseBytes: 0 };
  const endpoint = process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420";
  const key = `workspace-bench-${randomUUID()}`;

  const client = createClient<Registry>({
    endpoint,
    fetch: async (url, init) => {
      const body = init?.body;

      if (ArrayBuffer.isView(body)) counters.requestBytes += body.byteLength;
      else if (body instanceof ArrayBuffer) counters.requestBytes += body.byteLength;
      else if (body !== null && body !== undefined) throw new Error("expected a BARE request body");

      const response = await fetch(url, init);
      const arrayBuffer = response.arrayBuffer.bind(response);

      response.arrayBuffer = async () => {
        const bytes = await arrayBuffer();

        counters.responseBytes += bytes.byteLength;

        return bytes;
      };

      return response;
    },
  });

  const namespace = client.namespace.getOrCreate([key]);
  const repos = new Map<string, Workspace>();

  const reopen = (name: string) => {
    const repo = repos.get(name);

    assert(repo, `no actor for ${name}`);

    return repo;
  };

  const opened = (name: string, id: string) => {
    const repo = client.repo.get([key, id]);

    const workspace: Workspace = {
      commit: (input) => repo.commit(input),
      read: async (ref, path) => {
        const bytes = await repo.read(ref, path);

        return bytes === null ? null : Buffer.from(bytes, "base64");
      },
      stat: (ref, path) => repo.stat(ref, path),
      list: (ref, path) => repo.list(ref, path),
      log: (ref, opts) => repo.log(ref, opts),
      diff: (from, to) => repo.diff(from, to),
    };

    repos.set(name, workspace);

    return workspace;
  };

  return {
    kind: "repository",
    counters,
    create: async (name) => opened(name, (await namespace.create(name)).id),
    fork: async (source, name) => {
      const fork = await namespace.fork(source, name);
      const repo = opened(name, fork.id);

      assert.equal(fork.mode, "fork");

      return repo;
    },
    idle: () => setTimeout(IDLE_MS),
    reopen,
    close: async () => {
      try {
        for (const name of [...repos.keys()].reverse()) await namespace.delete(name);
      } finally {
        await client.dispose();
      }
    },
  };
}

function sqliteHost(): Host {
  const counters: Counters = { statements: 0, requestBytes: 0, responseBytes: 0 };
  const directory = mkdtempSync(join(tmpdir(), "workspace-actor-bench-"));
  const files = new Map<string, SqliteFile>();
  const path = (name: string) => join(directory, `${name}.sqlite`);

  const reopen = (name: string) => {
    files.get(name)?.close();

    const file = sqliteFile(path(name));

    files.set(name, file);

    return new Repository(spied(file.sql, () => { counters.statements++; }), { limits: LIMITS });
  };

  return {
    kind: "sqlite",
    counters,
    create: async (name) => {
      const repo = reopen(name);

      await repo.init({ defaultBranch: "main" });

      return repo;
    },
    fork: async (source, name) => {
      const parent = files.get(source);

      assert(parent, `no SQLite file for ${source}`);
      await parent.sql.execute("VACUUM INTO ?", path(name));
      counters.statements++;

      return reopen(name);
    },
    idle: async () => {},
    reopen,
    close: async () => {
      for (const file of files.values()) file.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

interface Sample extends Counters {
  ms: number;
}

async function measured<T>(host: Host, samples: Sample[], run: () => Promise<T>): Promise<T> {
  const before = { ...host.counters };
  const start = performance.now();
  const result = await run();
  const ms = performance.now() - start;

  samples.push({
    ms,
    statements: host.counters.statements - before.statements,
    requestBytes: host.counters.requestBytes - before.requestBytes,
    responseBytes: host.counters.responseBytes - before.responseBytes,
  });

  return result;
}

function spread(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  const lower = sorted[sorted.length % 2 === 0 ? middle - 1 : middle];

  assert(upper !== undefined && lower !== undefined);

  return { median: (lower + upper) / 2, min: sorted[0], max: sorted.at(-1), n: sorted.length };
}

function report(host: Host, operation: string, samples: Sample[]) {
  const pick = (key: keyof Sample) => spread(samples.map((sample) => sample[key]));

  const result = { operation, ms: pick("ms") };

  switch (host.kind) {
    case "workspace":
      console.log(JSON.stringify(result));
      break;
    case "repository":
      console.log(JSON.stringify({ ...result, requestBytes: pick("requestBytes"), responseBytes: pick("responseBytes") }));
      break;
    case "sqlite":
      console.log(JSON.stringify({ ...result, statements: pick("statements") }));
      break;
  }
}

async function repeated<T>(host: Host, name: string, n: number, prepare: () => () => Promise<T>, check: (value: T) => void) {
  const samples: Sample[] = [];

  for (let i = 0; i < n; i++) check(await measured(host, samples, prepare()));
  report(host, name, samples);
}

async function bench(host: Host, warmOnly: boolean) {
  const source = "source";
  const tree = firstTree(ORDINARY_SIZE_DIVISOR);
  const treeBytes = Object.values(tree).reduce((sum, text) => sum + Buffer.byteLength(text), 0);

  console.log(JSON.stringify({ backend: host.kind, node: process.version, files: FILES, treeBytes, commits: COMMITS }));

  const firstTrees: Sample[] = [];
  const repo = await host.create(source);
  const firstInput = { expect: null, message: "first tree", changes: tree };
  const first = await measured(host, firstTrees, () => repo.commit(firstInput));

  for (let i = 1; i < FIRST_TREE_RUNS; i++) {
    const scratch = await host.create(`first-${i}`);

    await measured(host, firstTrees, () => scratch.commit(firstInput));
  }

  report(host, "first tree", firstTrees);

  const tips = [first.commit];
  const commits: Sample[] = [];
  let filesChanged = 0;

  for (let i = 1; i <= COMMITS; i++) {
    const changes = smallChange(i);
    const input = { expect: tips.at(-1) ?? null, message: `change ${i}`, changes };

    filesChanged += Object.keys(changes).length;
    tips.push((await measured(host, commits, () => repo.commit(input))).commit);
  }

  console.log(JSON.stringify({ filesChanged }));
  report(host, "small commit", commits);
  report(host, "small commit, first 100", commits.slice(0, 100));
  report(host, "small commit, last 100", commits.slice(-100));

  const tip = tips.at(-1);
  const back100 = tips.at(-101);
  const back500 = tips.at(-501);

  assert(tip && back100 && back500);

  const readTip = smallFile();
  const readBack = smallFile();
  const bigPath = pathOf(0);
  const checkSmall = (file: Uint8Array | null) => assert(file && file.byteLength > 0);
  const checkBig = (file: Uint8Array | null) => assert.equal(file?.byteLength, 4 << 20);

  await repeated(host, "read small at tip", 50, () => () => repo.read("main", readTip), checkSmall);
  await repeated(host, "read small 500 back", 50, () => () => repo.read(back500, readBack), checkSmall);
  await repeated(host, "read 4 MiB at tip", 10, () => () => repo.read("main", bigPath), checkBig);
  await repeated(host, "list 20 files", 50, () => {
    const dir = `src/pkg${below(50)}/mod${below(10)}`;

    return () => repo.list("main", dir);
  }, (entries) => assert.equal(entries.length, 20));
  await repeated(host, "list root", 50, () => () => repo.list("main", ""), (entries) => assert.equal(entries.length, 1));
  await repeated(host, "stat file", 50, () => {
    const path = smallFile();

    return () => repo.stat("main", path);
  }, (entry) => assert(entry && entry.size > 0));
  await repeated(host, "log 50", 20, () => () => repo.log("main", { limit: 50 }), (entries) => assert.equal(entries.length, 50));
  await repeated(host, "log 50, offset 500", 20, () => () => repo.log("main", { limit: 50, offset: 500 }), (entries) => assert.equal(entries.length, 50));

  const diffPaths = (await repo.diff(back100, tip)).length;

  assert(diffPaths > 0);
  console.log(JSON.stringify({ diffPaths }));
  await repeated(host, "diff 100 back", 20, () => () => repo.diff(back100, tip), (entries) => assert.equal(entries.length, diffPaths));

  const forks: Sample[] = [];
  const forkCommits: Sample[] = [];

  for (let i = 0; i < FORKS; i++) {
    const fork = await measured(host, forks, () => host.fork(source, `fork-${i}`));
    const input = { expect: tip, message: `fork ${i}`, changes: smallChange(i) };

    await measured(host, forkCommits, () => fork.commit(input));
  }

  report(host, "fork", forks);
  report(host, "first commit on fork", forkCommits);

  if (warmOnly) return;

  const coldReads = [
    { name: "read small at tip after idle", ref: "main", path: readTip, check: checkSmall },
    { name: "read small 500 back after idle", ref: back500, path: readBack, check: checkSmall },
    { name: "read 4 MiB at tip after idle", ref: "main", path: bigPath, check: checkBig },
  ];

  for (const { name, ref, path, check } of coldReads) {
    const cold: Sample[] = [];

    for (let i = 0; i < COLD_SAMPLES; i++) {
      await host.idle();
      check(await measured(host, cold, () => host.reopen(source).read(ref, path)));
    }

    report(host, name, cold);
  }
}

const args = process.argv.slice(2);

if (args.some((arg) => !["--sqlite", "--repository", "--warm-only"].includes(arg)) || (args.includes("--sqlite") && args.includes("--repository"))) {
  throw new Error("usage: workspace-actor-bench.ts [--sqlite | --repository] [--warm-only]");
}

function chosenHost() {
  if (args.includes("--sqlite")) return sqliteHost();

  return args.includes("--repository") ? actorHost() : workspaceHost();
}

const host = chosenHost();

try {
  await bench(host, args.includes("--warm-only"));
} finally {
  await host.close();
}
