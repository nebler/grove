import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExportedFile } from "grove-store";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import type { Registry } from "../src/registry.js";
import type { Engine } from "../src/start.js";
import { forkWorkspace, workspaceRemote } from "../src/workspace.js";
import { type WorkspaceClient, workspaceClient } from "../src/workspace-client.js";

const START = fileURLToPath(new URL("../src/start.ts", import.meta.url));
const BIG_BYTES = 20 << 20;
const RACERS = 8;
const FORKS_UNDER_WRITES = 4;
const WHEN = { seconds: 1_700_000_000, offset: 0 };
const WHO = { name: "t", email: "t@t" };
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" };

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "buffer", maxBuffer: 4 * BIG_BYTES })).stdout;
const gitLine = async (cwd: string, ...args: string[]) => (await git(cwd, ...args)).toString().trim();

type Client = ReturnType<typeof createClient<Registry>>;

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

let dir = "";
let enginePort = 0;
let running: Running | null = null;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");

  await once(server, "listening");

  // SAFETY: a server listening on a TCP host and port has an AddressInfo address.
  const { port } = server.address() as AddressInfo;

  server.close();

  return port;
}

const PROBE = `await import(${JSON.stringify(new URL("./engine-probe.ts", import.meta.url))});`;

type Probe = `refs/heads/${string}` | "chunks" | "recovery" | "packLive" | "deleteEntriesAt" | "packsDead" | "watchPacks";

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

const engineRunning = (): Running => {
  assert.ok(running);

  return running;
};

const grove = (): Client => engineRunning().client;

let named = 0;
const clientOf = (name: string) => workspaceClient(grove().workspace.get([name]));

function workspace(name = `ws-${++named}`) {
  const handle = grove().workspace.getOrCreate([name]);

  return { name, handle, client: workspaceClient(handle) };
}

const outcome = (p: Promise<unknown>) => p.then(() => "landed", (e: Error) => (RivetError.isRivetError(e) ? `${e.group}.${e.code}: ${e.message}` : `${e.constructor.name}: ${e.message}`));

async function exported(client: WorkspaceClient, ref: string) {
  const { commit, files } = await client.exportFiles(ref);
  const all: ExportedFile[] = [];

  for await (const file of files) all.push(file);

  return { commit, files: all };
}

async function gitCommit(repo: string, files: Record<string, Buffer | string | null>, message: string, executable: string[] = []) {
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

async function gitExport(repo: string, ref: string) {
  const entries = (await gitLine(repo, "-c", "core.quotePath=false", "ls-tree", "-r", ref)).split("\n").map((l) => /^(\d+) blob \S+\t(.*)$/.exec(l) ?? []);
  const files = await Promise.all(entries.map(async ([, mode = "", path = ""]) => ({ path, mode, bytes: await git(repo, "cat-file", "blob", `${ref}:${path}`) })));

  return { commit: await gitLine(repo, "rev-parse", ref), files };
}

async function gitRepo(name: string) {
  const repo = join(dir, name);

  await git(dir, "init", "-q", "-b", "main", repo);

  return repo;
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "grove-workspace-engine-"));

  for (let tries = 1; running === null; tries++) {
    enginePort = await freePort();
    running = await startGroveProcess().catch((e: Error) => {
      if (tries === 3) throw e;

      return null;
    });
  }
});

after(async () => {
  await running?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const BIG = randomBytes(BIG_BYTES);
const ODD = "dir/ü ?&#%+.txt";
const FIRST = { "a.txt": "a\n", "dir/b.txt": "b\n", [ODD]: "odd\n", "run.sh": "#!/bin/sh\n", "big.bin": BIG };

async function firstCommit(client: WorkspaceClient) {
  return client.commit({
    expect: null, message: "start", author: WHO, committer: WHO, time: WHEN, modes: { "run.sh": "100755" },
    changes: { "a.txt": "a\n", "dir/b.txt": "b\n", [ODD]: "odd\n", "run.sh": "#!/bin/sh\n" }, bytes: { "big.bin": BIG.toString("base64") },
  });
}

it("grove started with no engine of its own has given the engine it starts a block cache of 32 MiB", () => {
  assert.equal(engineRunning().blockCache, "33554432");
});

it("files committed over a real engine, one of 20 MiB, read back byte for byte through the streamed routes, and the export is the commit git makes of them", { timeout: 120_000 }, async () => {
  const { client } = workspace();
  const { commit } = await firstCommit(client);
  const repo = await gitRepo("first");

  assert.deepEqual({
    commit,
    big: (await client.read("main", "big.bin"))?.equals(BIG),
    absent: await client.read("main", "none"),
    many: await client.readMany(commit, ["a.txt", "none", "run.sh"]),
    odd: await client.read(commit, ODD),
    bigInMany: (await client.readMany("main", ["big.bin"]))[0]?.equals(BIG),
    exported: await exported(client, "main"),
  }, {
    commit: await gitCommit(repo, FIRST, "start", ["run.sh"]),
    big: true,
    absent: null,
    many: [Buffer.from("a\n"), null, Buffer.from("#!/bin/sh\n")],
    odd: Buffer.from("odd\n"),
    bigInMany: true,
    exported: await gitExport(repo, "HEAD"),
  });
});

async function gitCommitInfo(repo: string, oid: string) {
  const text = (await git(repo, "cat-file", "commit", oid)).toString();
  const [head = "", message = ""] = text.split(/\n\n(.*)/s);
  const field = (name: string) => head.split("\n").flatMap((l) => (l.startsWith(`${name} `) ? [l.slice(name.length + 1)] : []));

  return { oid, tree: field("tree")[0], parents: field("parent"), author: field("author")[0], committer: field("committer")[0], message };
}

async function twoCommits(client: WorkspaceClient) {
  const first = await client.commit({ expect: null, message: "start", author: WHO, committer: WHO, time: WHEN, changes: { "a.txt": "a\n", "dir/b.txt": "b\n" }, bytes: {} });
  const second = await client.commit({ expect: first.commit, message: "next", author: WHO, committer: WHO, time: WHEN, changes: { "a.txt": "A\n", "dir/b.txt": null }, bytes: { "c.bin": "AID/" } });

  return [first.commit, second.commit];
}

async function gitTwoCommits(name: string) {
  const repo = await gitRepo(name);
  const first = await gitCommit(repo, { "a.txt": "a\n", "dir/b.txt": "b\n" }, "start");
  const second = await gitCommit(repo, { "a.txt": "A\n", "dir/b.txt": null, "c.bin": Buffer.from([0x00, 0x80, 0xff]) }, "next");

  return { repo, first, second };
}

it("list, stat, filePaths, log, diff, readCommit and branches answer over a real engine with what git reads of the same history", async () => {
  const { client } = workspace();
  const [first, second] = await twoCommits(client);
  const { repo, first: gitFirst, second: gitSecond } = await gitTwoCommits("history");

  assert.deepEqual({
    ids: [first, second],
    list: await client.list("main"),
    stat: await client.stat("main", "a.txt"),
    filePaths: await client.filePaths("main"),
    log: await client.log("main"),
    diff: await client.diff(first ?? "", second ?? ""),
    readCommit: await client.readCommit(second ?? ""),
    branches: await client.branches(),
  }, {
    ids: [gitFirst, gitSecond],
    list: [
      { mode: "100644", name: "a.txt", oid: await gitLine(repo, "rev-parse", "HEAD:a.txt") },
      { mode: "100644", name: "c.bin", oid: await gitLine(repo, "rev-parse", "HEAD:c.bin") },
    ],
    stat: { mode: "100644", oid: await gitLine(repo, "rev-parse", "HEAD:a.txt"), size: 2 },
    filePaths: ["a.txt", "c.bin"],
    log: [await gitCommitInfo(repo, gitSecond), await gitCommitInfo(repo, gitFirst)],
    diff: [{ path: "a.txt", status: "modified" }, { path: "c.bin", status: "added" }, { path: "dir/b.txt", status: "deleted" }],
    readCommit: await gitCommitInfo(repo, gitSecond),
    branches: [{ name: "main", ref: "refs/heads/main", oid: gitSecond }],
  });
});

it("a rewind over a real engine with a stale expect, or onto a kept name taken, moves neither branch, and one that lands moves both", async () => {
  const { client } = workspace();
  const [a = "", b = ""] = await twoCommits(client);
  const { commit: taken } = await client.commit({ branch: "taken", expect: null, message: "t", changes: { t: "t" }, bytes: {} });

  assert.deepEqual({
    stale: await outcome(client.rewind("main", { expect: a, to: a, keepAs: "before" })),
    keptTaken: await outcome(client.rewind("main", { expect: b, to: a, keepAs: "taken" })),
    unmoved: await client.branches(),
    landed: await client.rewind("main", { expect: b, to: a, keepAs: "before" }),
    moved: await client.branches(),
    reads: [await client.read("main", "a.txt"), await client.read("before", "a.txt")],
  }, {
    stale: `ConflictError: refs/heads/main moved: expected ${a}, is ${b}`,
    keptTaken: `ConflictError: refs/heads/taken moved: expected none, is ${taken}`,
    unmoved: [{ name: "main", ref: "refs/heads/main", oid: b }, { name: "taken", ref: "refs/heads/taken", oid: taken }],
    landed: { kept: { name: "refs/heads/before", from: null, to: b }, moved: { name: "refs/heads/main", from: b, to: a } },
    moved: [
      { name: "before", ref: "refs/heads/before", oid: b }, { name: "main", ref: "refs/heads/main", oid: a }, { name: "taken", ref: "refs/heads/taken", oid: taken },
    ],
    reads: [Buffer.from("a\n"), Buffer.from("A\n")],
  });
});

it("gc over a real engine after commits and a rewind deletes nothing a branch reaches, and every commit's files still read", async () => {
  const { client } = workspace();
  const [a = "", b = ""] = await twoCommits(client);

  await client.rewind("main", { expect: b, to: a, keepAs: "before" });

  const ran = await client.gc();
  const { repo } = await gitTwoCommits("gc");

  assert.ok(!("deferred" in ran));
  assert.deepEqual({
    gc: { ...ran, ms: 0 },
    a: await client.readMany(a, ["a.txt", "dir/b.txt"]),
    b: await exported(client, b),
  }, {
    gc: { reachable: (await gitLine(repo, "rev-list", "--objects", "--all")).split("\n").length, deleted: 0, repacked: 0, ms: 0 },
    a: [Buffer.from("a\n"), Buffer.from("b\n")],
    b: { commit: b, files: [{ path: "a.txt", mode: "100644", bytes: Buffer.from("A\n") }, { path: "c.bin", mode: "100644", bytes: Buffer.from([0x00, 0x80, 0xff]) }] },
  });
});

it("an export of 20 MiB open over a real engine defers gc, and once its caller stops reading the engine ends it, so gc runs", { timeout: 60_000 }, async () => {
  const { client } = workspace();

  await firstCommit(client);

  const { files } = await client.exportFiles("main");
  const first = await files.next();
  const open = await client.gc();

  await files.return(undefined);

  const closed = await client.gc();

  assert.deepEqual({ first: first.value, open, closed: "deferred" in closed ? closed : "ran" }, {
    first: { path: "a.txt", mode: "100644", bytes: Buffer.from("a\n") },
    open: { deferred: "requests under way" },
    closed: "ran",
  });
});

it("commits racing from eight clients on one tip land one and refuse the rest as conflicts, and each retried on the new tip lands, none lost", async () => {
  const { name, client } = workspace();
  const { commit: tip } = await client.commit({ expect: null, message: "base", changes: { base: "b" }, bytes: {} });
  const clients = Array.from({ length: RACERS }, () => createClient<Registry>(engineRunning().engine));
  const racer = (rivet: Client, i: number) => workspaceClient(rivet.workspace.get([name])).commit({ expect: tip, message: `r${i}`, changes: { [`r${i}`]: "x" }, bytes: {} });

  const retried = async (rivet: Client, i: number) => {
    const ws = workspaceClient(rivet.workspace.get([name]));

    for (;;) {
      const [main] = await ws.branches();

      if (await outcome(ws.commit({ expect: main?.oid ?? null, message: `s${i}`, changes: { [`s${i}`]: "y" }, bytes: {} })) === "landed") return;
    }
  };

  try {
    const raced = await Promise.all(clients.map((c, i) => outcome(racer(c, i))));

    await Promise.all(clients.map(retried));

    assert.deepEqual({
      landed: raced.filter((r) => r === "landed").length,
      refused: raced.filter((r) => r.startsWith(`ConflictError: refs/heads/main moved: expected ${tip}, is `)).length,
      files: (await client.filePaths("main")).length,
      commits: (await client.log("main", { limit: 100 })).length,
    }, { landed: 1, refused: RACERS - 1, files: 2 + RACERS, commits: 2 + RACERS });
  } finally {
    await Promise.all(clients.map((c) => c.dispose()));
  }
});

it("a workspace forked over a real engine starts with its source's branches and files, and after the fork each one's commits stay its own", async () => {
  const { name, client } = workspace();
  const [, b = ""] = await twoCommits(client);

  await forkWorkspace(grove().workspace, name, `${name}-fork`);

  const fork = clientOf(`${name}-fork`);
  const atFork = { branches: await fork.branches(), files: await exported(fork, "main") };
  const { commit: inFork } = await fork.commit({ expect: b, message: "fork", changes: { "a.txt": "fork\n" }, bytes: {} });
  const { commit: inSource } = await client.commit({ expect: b, message: "source", changes: { "a.txt": "source\n" }, bytes: {} });

  assert.deepEqual({
    atFork,
    branches: [await client.branches(), await fork.branches()],
    reads: [await client.read("main", "a.txt"), await fork.read("main", "a.txt")],
    taken: await outcome(forkWorkspace(grove().workspace, name, `${name}-fork`)),
    noSource: await outcome(forkWorkspace(grove().workspace, `${name}-none`, `${name}-none-fork`)),
  }, {
    atFork: { branches: [{ name: "main", ref: "refs/heads/main", oid: b }], files: await exported(client, b) },
    branches: [[{ name: "main", ref: "refs/heads/main", oid: inSource }], [{ name: "main", ref: "refs/heads/main", oid: inFork }]],
    reads: [Buffer.from("source\n"), Buffer.from("fork\n")],
    taken: `ConflictError: workspace ${name}-fork moved: expected none, is ${await grove().workspace.get([`${name}-fork`]).resolve()}`,
    noSource: `actor.not_found: Actor not found: workspace:["${name}-none"] (https://www.rivet.dev/docs/clients/javascript)`,
  });
});

it("forks taken while commits stream into their source each hold one of the source's commits, every file of it whole", { timeout: 60_000 }, async () => {
  const { name, client } = workspace();
  let tip = (await client.commit({ expect: null, message: "0", changes: { base: "b" }, bytes: {} })).commit;
  let writing = true;

  const writer = (async () => {
    for (let n = 0; writing; n++) tip = (await client.commit({ expect: tip, message: `${n}`, changes: { [`f${n % 8}`]: `${n}`.repeat(1 << 16) }, bytes: { [`g${n}`]: randomBytes(1 << 16).toString("base64") } })).commit;
  })();

  const forks = Array.from({ length: FORKS_UNDER_WRITES }, (_, i) => `${name}-${i}`);

  for (const fork of forks) await setTimeout(100).then(() => forkWorkspace(grove().workspace, name, fork));

  writing = false;
  await writer;

  const held = await Promise.all(forks.map(async (fork) => exported(clientOf(fork), "main")));
  const fromSource = await Promise.all(held.map(async ({ commit }) => exported(client, commit)));

  assert.deepEqual(held, fromSource);
});

it("forks of forks over a real engine land 16 deep, the fork of the 16th is refused as a limit, and the deepest reads and writes", { timeout: 60_000 }, async () => {
  const { name, client } = workspace();
  const { commit } = await client.commit({ expect: null, message: "root", changes: { f: "root" }, bytes: {} });
  const forks: string[] = [];

  for (let depth = 1; depth <= 17; depth++) forks.push(await outcome(forkWorkspace(grove().workspace, depth === 1 ? name : `${name}-${depth - 1}`, `${name}-${depth}`)));

  const deepest = clientOf(`${name}-16`);

  assert.deepEqual({
    forks,
    read: await deepest.read("main", "f"),
    write: await outcome(deepest.commit({ expect: commit, message: "deep", changes: { f: "deep" }, bytes: {} })),
  }, {
    forks: [...Array.from({ length: 16 }, () => "landed"), `LimitError: workspace ${name}-16 is 16 forks deep, Rivet's fork depth: it can't be forked`],
    read: Buffer.from("root"),
    write: "landed",
  });
});

it("errors over a real engine: a bad path is invalid_input, a diff or export of no commit not_found, paths over 32 MiB a limit, a commit with no changes or with bytes not in strict base64 invalid_input, and one over RivetKit's message a limit refused before it is sent", async () => {
  const { handle, client } = workspace();
  const long = "a".repeat(4097);
  const tooLong = `InputError: ${"a".repeat(100)}…: a path is at most 4096 bytes`;

  await client.commit({ expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  assert.deepEqual({
    stat: await outcome(client.stat("main", long)),
    read: await outcome(client.read("main", long)),
    absent: await outcome(client.read("nothing", long)),
    readMany: await outcome(client.readMany("main", ["a", long])),
    paths: await outcome(client.readMany("main", Array.from({ length: 8193 }, () => "a".repeat(4096)))),
    export: await outcome(client.exportFiles("nothing")),
    missing: [await client.log("nothing"), await client.read("nothing", "a"), await client.stat("nothing", "a"), await client.list("nothing")],
    diff: await outcome(client.diff("nothing", "main")),
    noChanges: await outcome(handle.commit(JSON.parse('{"expect":null,"message":"m","bytes":{}}'))),
    noBytes: await outcome(handle.commit(JSON.parse('{"expect":null,"message":"m","changes":{}}'))),
    unpadded: await outcome(handle.commit({ expect: "any", message: "m", changes: {}, bytes: { b: "QQ" } })),
    lenient: await outcome(handle.commit({ expect: "any", message: "m", changes: {}, bytes: { b: "QQ==!" } })),
    overMessage: await outcome(client.commit({ expect: null, message: "big", changes: {}, bytes: { big: Buffer.alloc(25 << 20).toString("base64") } })),
  }, {
    stat: tooLong,
    read: tooLong,
    absent: tooLong,
    readMany: tooLong,
    paths: "LimitError: the paths come to over 32 MiB, the most one readMany takes",
    export: "NotFoundError: no commit at nothing",
    missing: [[], null, null, []],
    diff: "NotFoundError: no commit at nothing",
    noChanges: "user.invalid_input: a commit's changes are an object of paths to text or null",
    noBytes: "user.invalid_input: a commit's bytes are an object of paths to base64",
    unpadded: "user.invalid_input: b: a file's bytes are strict base64",
    lenient: "user.invalid_input: b: a file's bytes are strict base64",
    overMessage: "LimitError: the commit comes to 34952599 bytes sent, over the 33488896 one RivetKit message takes: commit fewer files at once",
  });
});

it("a commit through the client whose JSON is exactly 33,488,896 bytes, RivetKit's message less 64 KiB, lands over a real engine, and one a byte longer is refused as a limit before it is sent", { timeout: 120_000 }, async () => {
  const { client } = workspace();
  const big = Buffer.alloc(25_116_624, 7);
  const edge = { expect: null, message: "edge", changes: {}, bytes: { big: big.toString("base64") } };

  assert.deepEqual({
    sent: Buffer.byteLength(JSON.stringify(edge)),
    over: await outcome(client.commit({ ...edge, message: "edge!" })),
    edge: await outcome(client.commit(edge)),
    read: (await client.read("main", "big"))?.equals(big),
  }, {
    sent: 33_488_896,
    over: "LimitError: the commit comes to 33488897 bytes sent, over the 33488896 one RivetKit message takes: commit fewer files at once",
    edge: "landed",
    read: true,
  });
});

it("answers over a real engine past what one action's result carries are refused as a limit: a diff and the file paths of 4,500 paths of 4,000 bytes, and the log and a commit of a 13 MiB message", { timeout: 120_000 }, async () => {
  const { client } = workspace();
  const deep = `${"d".repeat(199)}/`.repeat(19);
  const paths = Array.from({ length: 4500 }, (_, i) => `${deep}${String(i).padStart(200, "0")}`);
  const { commit: a } = await client.commit({ expect: null, message: "one", changes: { a: "a" }, bytes: {} });
  const { commit: b } = await client.commit({ expect: a, message: "many", changes: Object.fromEntries(paths.map((p) => [p, "x"])), bytes: {} });
  const { commit: c } = await client.commit({ expect: b, message: "m".repeat(13 << 20), changes: { a: "b" }, bytes: {} });
  const over = "LimitError: the answer comes to over 12 MiB, the most one RivetKit action's result carries: ask for less";

  assert.deepEqual({
    diff: await outcome(client.diff(a, b)),
    filePaths: await outcome(client.filePaths(b)),
    log: await outcome(client.log(c)),
    readCommit: await outcome(client.readCommit(c)),
    earlier: (await client.log(b)).map((commit) => commit.message),
  }, { diff: over, filePaths: over, log: over, readCommit: over, earlier: ["many\n", "one\n"] });
});

it("a repository actor's file of 10 MiB, 13.3 MiB as base64, is refused over a real engine as Artifacts refuses a limit, INVALID_INPUT, by read, readBlob, artifactsReadBlob and artifactsReadFile", { timeout: 120_000 }, async () => {
  const repo = grove().repo.getOrCreate([`repo-${++named}`], { createWithInput: { defaultBranch: "main", readOnly: false } });
  const ten = "x".repeat(10 << 20);

  await writeFile(join(dir, "ten"), ten);

  const blob = await gitLine(dir, "hash-object", "ten");
  const over = "user.INVALID_INPUT: the file comes to over 12 MiB as base64, the most one RivetKit action's result carries: ask for less";

  await repo.commit({ expect: null, message: "ten", changes: { ten } });

  assert.deepEqual({
    stat: await repo.stat("main", "ten"),
    read: await outcome(repo.read("main", "ten")),
    readBlob: await outcome(repo.readBlob(blob)),
    artifactsReadBlob: await outcome(repo.artifactsReadBlob(blob)),
    artifactsReadFile: await outcome(repo.artifactsReadFile({ ref: "main", path: "ten" })),
  }, { stat: { mode: "100644", oid: blob, size: 10 << 20 }, read: over, readBlob: over, artifactsReadBlob: over, artifactsReadFile: over });
});

it("a workspace the engine puts to sleep with an export open finishes the export, then wakes with its files and takes a commit", { timeout: 60_000 }, async () => {
  const { handle, client } = workspace();
  const [a = "", b = ""] = await twoCommits(client);
  const { endpoint, namespace, token } = engineRunning().engine;
  const { files } = await client.exportFiles("main");
  const first = await files.next();
  const slept = await fetch(`${endpoint}/actors/${await handle.resolve()}/sleep?namespace=${namespace}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
  const rest: ExportedFile[] = [];

  for await (const file of files) rest.push(file);

  assert.deepEqual({
    slept: slept.status,
    exported: [first.value, ...rest],
    after: await client.readMany(a, ["a.txt", "dir/b.txt"]),
    commit: await outcome(client.commit({ expect: b, message: "woke", changes: { w: "w" }, bytes: {} })),
  }, {
    slept: 200,
    exported: [{ path: "a.txt", mode: "100644", bytes: Buffer.from("A\n") }, { path: "c.bin", mode: "100644", bytes: Buffer.from([0x00, 0x80, 0xff]) }],
    after: [Buffer.from("a\n"), Buffer.from("b\n")],
    commit: "landed",
  });
});

async function restart(probe?: Probe) {
  await running?.stop();
  running = null;
  running = await startGroveProcess(probe);
}

async function confirmCrash() {
  const host = engineRunning();

  assert.deepEqual(await Promise.race([host.stopped, setTimeout(30_000, "no crash", { ref: false })]), [null, "SIGKILL"]);
  await host.client.dispose();
  running = null;
}

async function interrupted(write: Promise<unknown>, onRestart?: Probe) {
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

async function interruptedPush(cwd: string, remote: string, refs: string[], onRestart: Probe) {
  const client = spawn("git", ["push", "-q", remote, ...refs], {
    cwd, env: { ...process.env, ...GIT_ENV }, detached: true, stdio: "ignore",
  });

  await once(client, "spawn");

  const closed = once(client, "close");

  try {
    await confirmCrash();
  } finally {
    if (client.pid && client.exitCode === null && client.signalCode === null) stopGitGroup(client.pid);
    await closed;
  }

  await restart(onRestart);
}

it("a SIGKILL during a streamed push leaves a quarantined batch that wake-time gc collects before git retries", { timeout: 120_000 }, async () => {
  const src = await gitRepo("interrupted-push");

  await git(src, "config", "core.compression", "0");

  const tip = await gitCommit(src, { "big.bin": BIG.subarray(0, 9 << 20) }, "push");

  await restart("chunks");

  const { token, id } = await grove().namespace.getOrCreate(["recovery"]).create("push");
  const remote = () => `http://x:${token}@127.0.0.1:${engineRunning().port}/recovery/push.git`;

  await interruptedPush(src, remote(), ["main"], "recovery");

  const repo = grove().repo.get(["recovery", id]);
  const { refs, objects } = await repo.info();
  const recovery = await Promise.race([engineRunning().recovery, setTimeout(15_000, "no cleanup", { ref: false })]);

  assert.deepEqual({ refs, objects, recovery }, { refs: {}, objects: 0, recovery: [
    { gc: [{ due: 1 }], packs: ["quarantine"], chunks: 32 },
    { gc: [{ due: 0 }], packs: [], chunks: 0 },
  ] });
  await git(src, "push", "-q", remote(), "main");
  assert.equal(await gitLine(src, "ls-remote", remote(), "refs/heads/main"), tip + "\trefs/heads/main");
});

async function crashRepo(name: string) {
  const { token, id } = await grove().namespace.getOrCreate(["crashes"]).create(name);

  return {
    repo: () => grove().repo.get(["crashes", id]),
    remote: () => `http://x:${token}@127.0.0.1:${engineRunning().port}/crashes/${name}.git`,
  };
}

async function verifiedClone(remote: string, name: string) {
  const path = join(dir, name);

  await git(dir, "clone", "-q", remote, path);

  return { tip: await gitLine(path, "rev-parse", "HEAD"), fsck: await gitLine(path, "fsck", "--full", "--strict") };
}

const recoveredPacks = () => Promise.race([engineRunning().recovery, setTimeout(15_000, "no cleanup", { ref: false })]);

it("a SIGKILL after making a large push's pack live rolls back both refs and wake-time gc clears the pack before a retry", { timeout: 120_000 }, async () => {
  const src = await gitRepo("publishing");
  const files = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`f${i}`, `${i}\n`]));
  const tip = await gitCommit(src, files, "publish");

  await restart("packLive");

  const { repo, remote } = await crashRepo("publish");
  const refsToPush = ["main", "main:refs/heads/copy"];

  await interruptedPush(src, remote(), refsToPush, "watchPacks");

  const { refs, objects } = await repo().info();

  assert.deepEqual({ refs, objects, packs: await recoveredPacks() }, { refs: {}, objects: 0, packs: [
    { gc: [{ due: 1 }], packs: [["quarantine", 2003]], hidden: 0 },
    { gc: [{ due: 0 }], packs: [], hidden: 0 },
  ] });
  await git(src, "push", "-q", remote(), ...refsToPush);
  assert.deepEqual({ refs: (await repo().info()).refs, clone: await verifiedClone(remote(), "publish-clone") }, {
    refs: { "refs/heads/main": tip, "refs/heads/copy": tip }, clone: { tip, fsck: "" },
  });
});

async function interruptedCollection(target: "deleteEntriesAt" | "packsDead", name: string) {
  const src = await gitRepo(name);
  const tip = await gitCommit(src, { keep: "keep\n" }, "keep");

  await git(src, "checkout", "-qb", "discard");
  await gitCommit(src, { drop: BIG.subarray(0, 64 << 10) }, "discard");
  await restart(target);

  const { repo, remote } = await crashRepo(name);

  await git(src, "-c", "pack.window=0", "push", "-q", remote(), "main", "discard");
  await git(src, "push", "-q", remote(), ":refs/heads/discard");
  await interrupted(repo().gc(), "watchPacks");

  const { refs } = await repo().info();
  const packs = await recoveredPacks();
  const { objects } = await repo().info();

  assert.deepEqual({ refs, objects, clone: await verifiedClone(remote(), name + "-clone") }, {
    refs: { "refs/heads/main": tip }, objects: 3, clone: { tip, fsck: "" },
  });

  return packs;
}

it("a SIGKILL while gc deletes dead pack entries leaves the old index intact and wake-time gc reclaims only the discarded branch", { timeout: 120_000 }, async () => {
  assert.deepEqual(await interruptedCollection("deleteEntriesAt", "collect"), [
    { gc: [{ due: 1 }], packs: [["live", 6]], hidden: 3 },
    { gc: [{ due: 0 }], packs: [["live", 3]], hidden: 0 },
  ]);
});

it("a SIGKILL while repacking rolls back the pack swap and wake-time gc leaves one complete live pack", { timeout: 120_000 }, async () => {
  assert.deepEqual(await interruptedCollection("packsDead", "repack"), [
    { gc: [{ due: 1 }], packs: [["live", 3], ["quarantine", 3]], hidden: 0 },
    { gc: [{ due: 0 }], packs: [["live", 3]], hidden: 0 },
  ]);
});

it("a SIGKILL after the first ref write of a rewind leaves only the original branch on disk", { timeout: 120_000 }, async () => {
  await restart("refs/heads/saved");

  const { name, client } = workspace();
  const [a = "", b = ""] = await twoCommits(client);

  await interrupted(client.rewind("main", { expect: b, to: a, keepAs: "saved" }));

  const recovered = clientOf(name);

  assert.deepEqual({ branches: await recovered.branches(), file: await recovered.read("main", "a.txt") }, {
    branches: [{ name: "main", ref: "refs/heads/main", oid: b }], file: Buffer.from("A\n"),
  });
});

it("a SIGKILL after writing a commit's ref rolls back the new branch and leaves main readable", { timeout: 120_000 }, async () => {
  await restart("refs/heads/draft");

  const { name, client } = workspace();
  const [, b] = await twoCommits(client);

  await interrupted(client.commit({ branch: "draft", expect: null, message: "draft", changes: { draft: "unfinished" }, bytes: {} }));

  const recovered = clientOf(name);

  assert.deepEqual({ branches: await recovered.branches(), file: await recovered.read("main", "a.txt") }, {
    branches: [{ name: "main", ref: "refs/heads/main", oid: b }], file: Buffer.from("A\n"),
  });
});

it("a workspace's branches, files, fork and read tokens outlive grove's process: restarted on the same storage, every actor wakes with what it had", { timeout: 120_000 }, async () => {
  const { name, client } = workspace();
  const [a = "", b = ""] = await twoCommits(client);

  await client.rewind("main", { expect: b, to: a, keepAs: "before" });
  await forkWorkspace(grove().workspace, name, `${name}-fork`);

  const seen = async () => ({
    branches: await clientOf(name).branches(),
    files: await exported(clientOf(name), "before"),
    fork: await clientOf(`${name}-fork`).readMany("main", ["a.txt", "dir/b.txt"]),
    tokens: [await clientOf(name).readToken(), await clientOf(`${name}-fork`).readToken()],
  });

  const before = await seen();

  await restart();

  assert.deepEqual(await seen(), before);
});

it("a workspace and its fork clone through the front door with each one's read token, by git's reading their histories, and refuse the other's token, a push and no token", { timeout: 120_000 }, async () => {
  const { name, client } = workspace();
  const [, b = ""] = await twoCommits(client);

  await forkWorkspace(grove().workspace, name, `${name}-fork`);

  const fork = clientOf(`${name}-fork`);
  await fork.commit({ expect: b, message: "fork", author: WHO, committer: WHO, time: WHEN, changes: { "a.txt": "fork\n" }, bytes: {} });
  const [token, forkToken] = [await client.readToken(), await fork.readToken()];
  const { repo, first, second } = await gitTwoCommits("cloned-by-git");
  const forked = await gitCommit(repo, { "a.txt": "fork\n" }, "fork");
  const base = `http://127.0.0.1:${engineRunning().port}`;
  const remote = (ws: string, secret: string) => workspaceRemote(base, ws).replace("://", `://x:${secret}@`);

  const cloned = async (ws: string, secret: string, into: string) => {
    await git(dir, "clone", "-q", remote(ws, secret), join(dir, into));

    return { log: await gitLine(join(dir, into), "log", "--format=%H %s", "main"), fsck: await gitLine(join(dir, into), "fsck", "--full", "--strict") };
  };

  const status = async (ws: string, secret: string | null, path = "/info/refs?service=git-upload-pack", method = "GET") => (await fetch(`${workspaceRemote(base, ws)}${path}`, {
    method, headers: secret === null ? {} : { authorization: `Basic ${Buffer.from(`x:${secret}`).toString("base64")}` },
  })).status;

  assert.deepEqual({
    source: await cloned(name, token, "clone-source"),
    fork: await cloned(`${name}-fork`, forkToken, "clone-fork"),
    sourceTokenOnFork: await status(`${name}-fork`, token),
    forkTokenOnSource: await status(name, forkToken),
    none: await status(name, null),
    receiveAdvertised: await status(name, token, "/info/refs?service=git-receive-pack"),
    pushed: await status(name, token, "/git-receive-pack", "POST"),
    push: await outcome(git(join(dir, "clone-source"), "push", "-q", "origin", "main:pushed")),
    absent: await status(`${name}-none`, token),
  }, {
    source: { log: `${second} next\n${first} start`, fsck: "" },
    fork: { log: `${forked} fork\n${second} next\n${first} start`, fsck: "" },
    sourceTokenOnFork: 401,
    forkTokenOnSource: 401,
    none: 401,
    receiveAdvertised: 403,
    pushed: 403,
    push: `Error: Command failed: git push -q origin main:pushed\nfatal: unable to access '${workspaceRemote(base, name)}/': The requested URL returned error: 403\n`,
    absent: 404,
  });
});

it("branches made, moved and deleted over a real engine are what the workspace's branches then list", async () => {
  const { client } = workspace();
  const [a = "", b = ""] = await twoCommits(client);

  await client.rewind("main", { expect: b, to: a, keepAs: "before-rewind-1" });

  assert.deepEqual({
    created: await client.createBranch("side", a),
    moved: await client.moveBranch("side", { expect: a, to: b }),
    stale: await outcome(client.deleteBranch("side", a)),
    kept: await client.deleteBranch("before-rewind-1", b),
    branches: await client.branches(),
  }, {
    created: { name: "refs/heads/side", from: null, to: a },
    moved: { name: "refs/heads/side", from: a, to: b },
    stale: `ConflictError: refs/heads/side moved: expected ${a}, is ${b}`,
    kept: { name: "refs/heads/before-rewind-1", from: b, to: null },
    branches: [{ name: "main", ref: "refs/heads/main", oid: a }, { name: "side", ref: "refs/heads/side", oid: b }],
  });
});

it("the engine rolls back 129 MiB in one transaction, accepts it split, and returns admission on unread, cancelled and idle streams", { timeout: 120_000 }, async () => {
  const script = fileURLToPath(new URL("./engine-limits.ts", import.meta.url));
  const port = await freePort();

  const { stdout } = await run(process.execPath, ["--import", "tsx", script], {
    timeout: 110_000,
    env: { ...process.env, RIVET_ENDPOINT: "", RIVETKIT_STORAGE_PATH: join(dir, "limits"), RIVET_RUN_ENGINE_PORT: String(port), RIVET_RUN_SERVICES: "0" },
  });

  assert.deepEqual(stdout.split("\n").filter((line) => /^(boundary|readers) /.test(line)), [
    'boundary {"rejected":true,"rolledBack":[{"n":0}],"split":[{"n":129}]}',
    'readers {"returned":0,"streaming":201392128,"cancelled":0,"aborted":0,"held":21037056,"stillHeld":21037056,"idle":0}',
  ]);
});
