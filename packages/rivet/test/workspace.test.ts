import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { Admission, ConflictError, type ExportedFile, type GcOutcome, LimitError, Repository, defaultLimits } from "grove-store";
import { memorySql } from "grove-store/testing";
import { RivetError } from "rivetkit";
import { isActorNotFound, unwrapStoreError } from "../src/errors.js";
import { repoActor } from "../src/repo.js";
import type { BranchMoved, UpkeepCtx } from "../src/upkeep.js";
import { type WorkspaceActors, forkWorkspace, workspaceActor } from "../src/workspace.js";
import { type WorkspaceClient, type WorkspaceHandle, workspaceClient } from "../src/workspace-client.js";
import { exportPlan, held, readManyPlan, readPlan } from "../src/workspace-requests.js";

const BIN = "b769bc26c4bf7ffbb8b5e1ae9f752c6946331ac4";
const UPPER_A = "f70f10e4db19068f79bc43844b49f3eece45c4e8";

async function workspace(admission = new Admission(2 ** 30), saveState: () => Promise<void> = async () => undefined) {
  const { actions, onRequest } = workspaceActor(admission, defaultLimits).config;
  const db = memorySql();
  const moved: BranchMoved[] = [];
  const alarms: string[] = [];

  assert.ok(actions && onRequest);
  await new Repository(db).init({ defaultBranch: "main" });

  const context: UpkeepCtx = {
    state: { gcAt: 0, gcDeferrals: 0 },
    schedule: { after: async (_, action) => (alarms.push(action), String(alarms.length)), cancel: async () => true, list: async () => [] },
    broadcast: (_, event) => void moved.push(event),
  };

  // SAFETY: the fake supplies every context field the workspace's actions read.
  const ctx = { ...context, db, key: ["ws"], vars: { repo: null }, saveState } as UpkeepCtx & Parameters<typeof actions.commit>[0] & Parameters<typeof onRequest>[0];

  const requests = {
    fetch: async (input: string, init?: RequestInit) => {
      const sent = init?.body ? Buffer.from(await new Response(init.body).arrayBuffer()) : null;
      const returned = new AbortController();

      const body = sent && new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          await setImmediate();

          if (returned.signal.aborted) controller.error(new Error("RivetKit ends a request's body once onRequest returns"));
          else {
            controller.enqueue(sent);
            controller.close();
          }
        },
      }, { highWaterMark: 0 });

      // SAFETY: Node's Request takes `duplex`, which a body that is a stream needs and TypeScript's RequestInit does not declare.
      const answer = await onRequest(ctx, new Request(new URL(input, "http://actor"), { method: init?.method, body, duplex: "half" } as RequestInit));

      returned.abort();

      return new Response(answer.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform: (chunk, out) => out.enqueue(chunk.slice()) })), { status: answer.status });
    },
  };

  const served = (path: string) => onRequest(ctx, new Request(new URL(path, "http://actor")));
  // SAFETY: each of the actor's actions takes its context first and then the arguments its handle's action of that name takes.
  const bound = Object.entries(actions).map(([name, action]) => [name, (action as (c: typeof ctx, ...rest: never[]) => Promise<object | string | null>).bind(undefined, ctx)]);
  // SAFETY: the bound actions and the fake's fetch are every member of a workspace's handle.
  const handle = { ...Object.fromEntries(bound), ...requests } as WorkspaceHandle;

  return { actions, ctx, onRequest, requests, handle, client: workspaceClient(handle), served, moved, alarms };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "landed", (e: Error) => (RivetError.isRivetError(e) ? `${e.code}: ${e.message}` : `${e.constructor.name}: ${e.message}`));

async function exported(client: WorkspaceClient, ref: string, dir?: string) {
  const { commit, files } = await client.exportFiles(ref, dir);
  const all: ExportedFile[] = [];

  for await (const file of files) all.push(file);

  return { commit, files: all };
}

it("the workspace actor commits files and reads them back as the store does, the bytes whole through its requests", async () => {
  const { actions, ctx, client, moved } = await workspace();
  const first = await actions.commit(ctx, { expect: null, message: "start", changes: { "a.txt": "a\n", "dir/b.txt": "b\n" }, bytes: { "dir/bin": "AID/" } });
  const second = await actions.commit(ctx, { expect: first.commit, message: "next", changes: { "a.txt": "A\n", "dir/b.txt": null }, bytes: {} });

  assert.deepEqual({
    moved,
    read: await client.read("main", "a.txt"),
    absent: await client.read("main", "none"),
    readMany: await client.readMany(first.commit, ["a.txt", "dir/bin", "none"]),
    list: await actions.list(ctx, "main", "dir"),
    stat: await actions.stat(ctx, "main", "a.txt"),
    filePaths: await actions.filePaths(ctx, "main"),
    exported: await exported(client, first.commit, "dir"),
    log: (await actions.log(ctx, "main")).map((c) => [c.oid, c.message]),
    diff: await actions.diff(ctx, first.commit, second.commit),
    parents: (await actions.readCommit(ctx, second.commit))?.parents,
    branches: await actions.branches(ctx),
    stale: await codeOf(actions.commit(ctx, { expect: first.commit, message: "late", changes: { "a.txt": "late\n" }, bytes: {} })),
  }, {
    moved: [
      { branch: "refs/heads/main", from: null, to: first.commit },
      { branch: "refs/heads/main", from: first.commit, to: second.commit },
    ],
    read: Buffer.from("A\n"),
    absent: null,
    readMany: [Buffer.from("a\n"), Buffer.from([0x00, 0x80, 0xff]), null],
    list: [{ mode: "100644", name: "bin", oid: BIN }],
    stat: { mode: "100644", oid: UPPER_A, size: 2 },
    filePaths: ["a.txt", "dir/bin"],
    exported: { commit: first.commit, files: [{ path: "dir/b.txt", mode: "100644", bytes: Buffer.from("b\n") }, { path: "dir/bin", mode: "100644", bytes: Buffer.from([0x00, 0x80, 0xff]) }] },
    log: [[second.commit, "next\n"], [first.commit, "start\n"]],
    diff: [{ path: "a.txt", status: "modified" }, { path: "dir/b.txt", status: "deleted" }],
    parents: [first.commit],
    branches: [{ name: "main", ref: "refs/heads/main", oid: second.commit }],
    stale: `conflict: refs/heads/main moved: expected ${first.commit}, is ${second.commit}`,
  });
});

it("a rewind through the workspace actor refused for main keeps no branch, and one that lands moves and announces both", async () => {
  const { actions, ctx, moved } = await workspace();
  const { commit: a } = await actions.commit(ctx, { expect: null, message: "1", changes: { f: "1" }, bytes: {} });
  const { commit: b } = await actions.commit(ctx, { expect: a, message: "2", changes: { f: "2" }, bytes: {} });

  moved.length = 0;

  const refused = await codeOf(actions.rewind(ctx, "main", { expect: a, to: a, keepAs: "before-rewind-1" }));
  const branchesAfterRefusal = await actions.branches(ctx);
  const rewound = await actions.rewind(ctx, "main", { expect: b, to: a, keepAs: "before-rewind-1" });

  assert.deepEqual({ refused, branchesAfterRefusal, rewound, moved, branches: await actions.branches(ctx) }, {
    refused: `conflict: refs/heads/main moved: expected ${a}, is ${b}`,
    branchesAfterRefusal: [{ name: "main", ref: "refs/heads/main", oid: b }],
    rewound: { kept: { name: "refs/heads/before-rewind-1", from: null, to: b }, moved: { name: "refs/heads/main", from: b, to: a } },
    moved: [{ branch: "refs/heads/before-rewind-1", from: null, to: b }, { branch: "refs/heads/main", from: b, to: a }],
    branches: [{ name: "before-rewind-1", ref: "refs/heads/before-rewind-1", oid: b }, { name: "main", ref: "refs/heads/main", oid: a }],
  });
});

it("the repository actor's rewind is the same call: refused for main it is a conflict, and landed it moves and announces both", async () => {
  const actions = repoActor(new Admission(2 ** 30)).config.actions;
  const { ctx: workspaceCtx, moved } = await workspace();

  assert.ok(actions);

  // SAFETY: the fake supplies every context field the repository actor's rewind and commit read.
  const ctx = { ...workspaceCtx, vars: { repo: null, pauseArmed: false } } as UpkeepCtx & Parameters<typeof actions.rewind>[0];
  const { commit: a } = await actions.commit(ctx, { expect: null, changes: { f: "1" }, message: "1" });
  const { commit: b } = await actions.commit(ctx, { expect: a, changes: { f: "2" }, message: "2" });

  moved.length = 0;

  assert.deepEqual({
    refused: await codeOf(actions.rewind(ctx, "main", { expect: a, to: a, keepAs: "before-rewind-1" })),
    rewound: await actions.rewind(ctx, "main", { expect: b, to: a, keepAs: "before-rewind-1" }),
    moved,
  }, {
    refused: `conflict: refs/heads/main moved: expected ${a}, is ${b}`,
    rewound: { kept: { name: "refs/heads/before-rewind-1", from: null, to: b }, moved: { name: "refs/heads/main", from: b, to: a } },
    moved: [{ branch: "refs/heads/before-rewind-1", from: null, to: b }, { branch: "refs/heads/main", from: b, to: a }],
  });
});

it("an export of 24 MiB, past what one action's message holds as base64, streams every file whole", async () => {
  const { actions, ctx, client } = await workspace();
  const [x, y, z] = [Buffer.alloc(8 << 20, 1), Buffer.alloc(8 << 20, 2), Buffer.alloc(8 << 20, 3)];
  const { commit } = await actions.commit(ctx, { expect: null, message: "big", changes: {}, bytes: { x: x.toString("base64"), y: y.toString("base64"), z: z.toString("base64") } });

  assert.deepEqual(await exported(client, "main"), {
    commit,
    files: [{ path: "x", mode: "100644", bytes: x }, { path: "y", mode: "100644", bytes: y }, { path: "z", mode: "100644", bytes: z }],
  });
});

it("an export of 32 files of 256 KiB is handed to RivetKit's pump in two buffers it writes again, of its first line and of one file", async () => {
  const { actions, ctx, served } = await workspace();
  const files = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`f${String(i).padStart(2, "0")}`, Buffer.alloc(256 << 10, i).toString("base64")]));
  const { commit } = await actions.commit(ctx, { expect: null, message: "many", changes: {}, bytes: files });
  const reader = (await served("/export?ref=main")).body?.getReader();
  const buffers = new Set<ArrayBufferLike>();
  let bytes = 0;

  assert.ok(reader);

  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    buffers.add(next.value.buffer);
    bytes += next.value.byteLength;
  }

  const lines = `{"commit":"${commit}"}\n`.length + 32 * `{"path":"f00","mode":"100644","size":262144}\n`.length + `{"done":true}\n`.length;

  assert.deepEqual({ bytes, buffers: [...buffers].map((b) => b.byteLength) }, { bytes: lines + 32 * (256 << 10), buffers: [54, 256 << 10] });
});

it("an export its caller stops reading releases the workspace, so gc deferred while it was open then runs", async () => {
  const { actions, ctx, client } = await workspace();

  await actions.commit(ctx, { expect: null, message: "two", changes: { a: "a", b: "b" }, bytes: {} });

  const { files } = await client.exportFiles("main");
  const first = await files.next();
  const repo = ctx.vars.repo;

  assert.ok(repo);

  const outcome = (gc: GcOutcome) => ("deferred" in gc ? gc.deferred : "ran");
  const open = outcome(await repo.gc(10));

  await files.return(undefined);

  assert.deepEqual({ first, open, closed: outcome(await repo.gc(10)) }, {
    first: { done: false, value: { path: "a", mode: "100644", bytes: Buffer.from("a") } },
    open: "requests under way",
    closed: "ran",
  });
});

it("a store error reaches a request's caller as the store's own error class with its message, and paths over 32 MiB are refused as a limit", async () => {
  const { actions, ctx, client } = await workspace();
  const long = "a".repeat(4097);
  const { commit } = await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  assert.deepEqual({
    conflict: await codeOf(client.commit({ expect: null, message: "two", changes: { a: "b" }, bytes: {} })),
    read: await codeOf(client.read("main", long)),
    absent: await codeOf(client.read("nothing", long)),
    readMany: await codeOf(client.readMany("main", ["a", long])),
    readManyPaths: await codeOf(client.readMany("main", Array.from({ length: 8193 }, () => "a".repeat(4096)))),
    export: await codeOf(client.exportFiles("nothing")),
  }, {
    conflict: `ConflictError: refs/heads/main moved: expected none, is ${commit}`,
    read: `InputError: ${"a".repeat(100)}…: a path is at most 4096 bytes`,
    absent: `InputError: ${"a".repeat(100)}…: a path is at most 4096 bytes`,
    readMany: `InputError: ${"a".repeat(100)}…: a path is at most 4096 bytes`,
    readManyPaths: "LimitError: the paths come to over 32 MiB, the most one readMany takes",
    export: "NotFoundError: no commit at nothing",
  });
});

it("the client counts UTF-8 and every NUL before sending readMany, and the actor checks a raw body independently", async () => {
  const sent: number[] = [];

  const fetch = async (_url: string, init?: RequestInit) => {
    sent.push((await new Response(init?.body).arrayBuffer()).byteLength);
    throw new Error("sent");
  };

  const { ctx, onRequest, handle } = await workspace();
  const client = workspaceClient({ ...handle, fetch });
  const path = "é".repeat(2047) + "a";
  const exact = Array<string>(8192).fill(path);
  const raw = await onRequest(ctx, new Request("http://actor/read-many?ref=main", { method: "POST", body: new Uint8Array((32 << 20) + 1) }));

  assert.deepEqual({
    exact: await codeOf(client.readMany("main", exact)),
    over: await codeOf(client.readMany("main", [...exact.slice(1), path + "a"])),
    count: await codeOf(client.readMany("main", Array<string>(262145).fill("a"))),
    sent,
    raw: await raw.text(),
  }, {
    exact: "Error: sent",
    over: "LimitError: the paths come to over 32 MiB, the most one readMany takes",
    count: "LimitError: the paths are over 262144, the most one readMany takes",
    sent: [33554432],
    raw: '{"error":{"code":"limit","message":"the paths come to over 32 MiB, the most one readMany takes"}}\n',
  });
});

it("a body sent to /read-many that is not UTF-8 paths each ended by NUL is refused as the caller's input, and so is a path holding NUL", async () => {
  const { actions, ctx, requests, client } = await workspace();
  const refused = '{"error":{"code":"invalid_input","message":"the paths are not UTF-8 text, each ended by NUL"}}\n';
  const raw = async (body: Buffer) => (await requests.fetch("/read-many?ref=main", { method: "POST", body: new Uint8Array(body) })).text();

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  assert.deepEqual({
    raw: await Promise.all([Buffer.from([0xff, 0]), Buffer.from("a"), Buffer.from("a\0b")].map(raw)),
    nul: await codeOf(client.readMany("main", ["a\0b"])),
    empty: await client.readMany("main", []),
    read: (await client.readMany("main", ["a", "b"])).map((b) => b?.toString() ?? null),
  }, {
    raw: [refused, refused, refused],
    nul: "InputError: a path can't hold NUL",
    empty: [],
    read: ["a", null],
  });
});

it("a path that starts with U+FEFF names its own file in readMany, as it does in read, and not the file named without it", async () => {
  const { client } = await workspace();
  const paths = ["\ufeffnote", "note"];
  const { commit } = await client.commit({ expect: null, message: "both", changes: { "\ufeffnote": "marked", note: "plain" }, bytes: {} });
  const one = await Promise.all(paths.map((path) => client.read(commit, path)));
  const many = await client.readMany(commit, paths);

  assert.deepEqual([one, many].map((files) => files.map((b) => b && Buffer.from(b).toString())), [["marked", "plain"], ["marked", "plain"]]);
});

it("the paths of /read-many are read under the workspace's admission, 496 MiB held while they arrive, and within its fetch body deadline: busy with no room, a limit when the body stalls, and the room given back", async () => {
  const admission = new Admission(2 ** 30, { requestWaitMs: 10, fetchBodyMs: 100 });
  const { ctx, onRequest } = await workspace(admission);
  // SAFETY: Node's Request takes `duplex`, which a body that is a stream needs and TypeScript's RequestInit does not declare.
  const stalled = () => new Request("http://actor/read-many?ref=main", { method: "POST", body: new ReadableStream({ pull: () => new Promise(() => undefined) }), duplex: "half" } as RequestInit);
  const full = admission.tryEnter(2 ** 30);
  const busy = await (await onRequest(ctx, stalled())).text();

  full?.();

  const answer = onRequest(ctx, stalled());

  await setTimeout(50);

  const held = admission.used;
  const late = await (await answer).text();

  assert.deepEqual({ busy, held, late, after: admission.used }, {
    busy: '{"error":{"code":"busy","message":"server busy, try again"}}\n',
    held: 496 << 20,
    late: '{"error":{"code":"limit","message":"the paths took over 0.1 s to arrive"}}\n',
    after: 0,
  });
});

async function textOf(res: Response) {
  const chunks: string[] = [];

  for await (const chunk of res.body ?? []) chunks.push(Buffer.from(chunk).toString());

  return chunks.join("");
}

it("a read's answer is counted by the workspace's admission until it ends: a file's size and 64 KiB for its lines for /read and /read-many (and 256 bytes a file), six times the largest file a commit writes for /export, given back when each is read to its end or cancelled unread", async () => {
  const admission = new Admission(2 ** 30);
  const { actions, ctx, onRequest } = await workspace(admission);
  const asked = (path: string, body?: string) => onRequest(ctx, new Request(new URL(path, "http://actor"), body === undefined ? {} : { method: "POST", body }));

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  const read = await asked("/read?ref=main&path=a");
  const many = await asked("/read-many?ref=main", "a\0");
  const exported = await asked("/export?ref=main");
  const unread = admission.used;
  const texts = [await textOf(read), await textOf(many)];
  const afterTwo = admission.used;

  await exported.body?.cancel();

  assert.deepEqual({ unread, texts, afterTwo, after: admission.used }, {
    unread: 1 + (64 << 10) + (256 + 1 + (64 << 10)) + (192 << 20) + (64 << 10),
    texts: ['{"size":1}\na{"done":true}\n', '{"size":1}\na{"done":true}\n'],
    afterTwo: (192 << 20) + (64 << 10),
    after: 0,
  });
});

it("a hundred reads of one byte at once all land under an admission of 1 GiB, which would hold 16 at 64 MiB, each holding its byte and 64 KiB for its lines until its answer ends", async () => {
  const admission = new Admission(2 ** 30, { requestWaitMs: 10 });
  const { actions, ctx, onRequest } = await workspace(admission);

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  const answers = await Promise.all(Array.from({ length: 100 }, () => onRequest(ctx, new Request("http://actor/read?ref=main&path=a"))));
  const unread = admission.used;
  const texts = new Set(await Promise.all(answers.map(textOf)));

  assert.deepEqual({ unread, texts: [...texts], after: admission.used }, { unread: 100 * (1 + (64 << 10)), texts: ['{"size":1}\na{"done":true}\n'], after: 0 });
});

it("a read's room is given back when its request is aborted with its answer unread, for /read and for /export", async () => {
  const admission = new Admission(2 ** 30);
  const { actions, ctx, onRequest } = await workspace(admission);
  const aborted = new AbortController();
  const asked = (path: string) => onRequest(ctx, new Request(new URL(path, "http://actor"), { signal: aborted.signal }));

  await actions.commit(ctx, { expect: null, message: "two", changes: { a: "a", b: "b" }, bytes: {} });
  await asked("/read?ref=main&path=a");
  await asked("/export?ref=main");

  const unread = admission.used;

  aborted.abort();
  await setImmediate();

  assert.deepEqual({ unread, after: admission.used }, { unread: 1 + (64 << 10) + (192 << 20) + (64 << 10), after: 0 });
});

async function* chunksOf(...texts: string[]): AsyncGenerator<Uint8Array> {
  for (const text of texts) yield Buffer.from(text);
}

it("an answer held for more than it turns out to need keeps only what it needs, and one not pulled for its idle time gives that back and then fails as abandoned", async () => {
  const admission = new Admission(2 ** 30);
  const answer = await held(admission, { signal: new AbortController().signal, idleMs: 20 }, async () => ({ bytes: 1000, answer: async () => ({ frames: chunksOf("abc"), bytes: 10 }) }));
  const kept = admission.used;

  await setTimeout(50);

  const idle = admission.used;

  assert.deepEqual({ kept, idle, read: await codeOf(answer.text()) }, { kept: 10, idle: 0, read: "Error: the answer was not read for 0.02 s; it was abandoned" });
});

it("a /read holds six times its file and 64 KiB while the store reads it, as the store's read holds, and 64 KiB for a ref that names no commit; an /export holds six times the largest file the store writes, 32 MiB under a larger maxFileBytes", async () => {
  const repo = new Repository(memorySql());

  await repo.init({ defaultBranch: "main" });
  await repo.commit({ expect: "any", changes: { a: "abc" }, message: "one" });

  assert.deepEqual({
    read: (await readPlan(repo, "main", "a")).bytes,
    absent: (await readPlan(repo, "main", "none")).bytes,
    noCommit: (await readPlan(repo, "nothing", "a")).bytes,
    exported: exportPlan(repo, "main", "", { ...defaultLimits, maxFileBytes: 1 << 30 }).bytes,
  }, { read: 6 * 3 + (64 << 10), absent: 64 << 10, noCommit: 64 << 10, exported: (192 << 20) + (64 << 10) });
});

it("a /read-many of one byte read while another request waits for room keeps only its byte, 256 bytes for it and 64 KiB for its lines, and the waiting request gets in", async () => {
  const admission = new Admission(512 << 20);
  const repo = new Repository(memorySql());

  await repo.init({ defaultBranch: "main" });
  await repo.commit({ expect: "any", changes: { a: "a" }, message: "one" });

  const many = readManyPlan(repo, "main", new Request("http://actor/read-many?ref=main", { method: "POST", body: "a\0" }), admission);
  const queued: Promise<(() => void) | null>[] = [];
  const queuing = { ...many, answer: () => (queued.push(admission.enter(100 << 20, 1_000)), many.answer()) };
  const answer = await held(admission, { signal: new AbortController().signal, idleMs: 30_000 }, async () => queuing);
  const waiter = await queued[0];
  const used = admission.used;

  waiter?.();

  assert.deepEqual({ waiterIn: waiter !== null, used, text: await answer.text(), after: admission.used }, {
    waiterIn: true, used: (100 << 20) + 1 + 256 + (64 << 10), text: '{"size":1}\na{"done":true}\n', after: 0,
  });
});

it("a commit as it travels is refused as the caller's input when it or its modes are not an object, for a path in both its changes and its bytes, a mode for a path it does not write or deletes, and text that is not a string", async () => {
  const { actions, ctx } = await workspace();
  const hostile = (json: string) => codeOf(actions.commit(ctx, JSON.parse(json)));

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  assert.deepEqual({
    both: await hostile('{"expect":"any","message":"m","changes":{"a":"b"},"bytes":{"a":"Yg=="}}'),
    modeUnwritten: await hostile('{"expect":"any","message":"m","changes":{"a":"b"},"bytes":{},"modes":{"c":"100755"}}'),
    modeOnDelete: await hostile('{"expect":"any","message":"m","changes":{"a":null},"bytes":{},"modes":{"a":"100755"}}'),
    textNumber: await hostile('{"expect":"any","message":"m","changes":{"a":1},"bytes":{}}'),
    notObject: await Promise.all(['"commit"', "null", "[]"].map(hostile)),
    modesNotObject: await Promise.all(['["100755"]', '"100755"', "null"].map((modes) => hostile(`{"expect":"any","message":"m","changes":{"a":"b"},"bytes":{},"modes":${modes}}`))),
  }, {
    both: "invalid_input: a: a path is in a commit's changes or its bytes, not both",
    modeUnwritten: "invalid_input: c: a mode is for a path the commit writes",
    modeOnDelete: "invalid_input: a: a mode is for a path the commit writes",
    textNumber: "invalid_input: a: a file's text is a string, or null to delete it",
    notObject: Array.from({ length: 3 }, () => "invalid_input: a commit is an object of changes, bytes and a message"),
    modesNotObject: Array.from({ length: 3 }, () => "invalid_input: a commit's modes are an object of paths to modes"),
  });
});

it("a /read-many body of a million NULs is refused as more paths than one read takes before it is split, and an empty path as the caller's input, the room given back", async () => {
  const admission = new Admission(2 ** 30);
  const { actions, ctx, requests } = await workspace(admission);
  const raw = async (body: Buffer) => (await requests.fetch("/read-many?ref=main", { method: "POST", body: new Uint8Array(body) })).text();

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  assert.deepEqual({ flood: await raw(Buffer.alloc(1 << 20)), empty: await raw(Buffer.from("a\0\0")), after: admission.used }, {
    flood: '{"error":{"code":"limit","message":"the paths are over 262144, the most one readMany takes"}}\n',
    empty: '{"error":{"code":"invalid_input","message":"a path to read is never empty"}}\n',
    after: 0,
  });
});

it("through the workspace's client a refused rewind, branch move and commit are the store's own error classes, and a commit over one RivetKit message a limit refused before it is sent", async () => {
  const { client } = await workspace();
  const { commit: a } = await client.commit({ expect: null, message: "1", changes: { f: "1" }, bytes: {} });
  const { commit: b } = await client.commit({ expect: a, message: "2", changes: { f: "2" }, bytes: {} });

  assert.deepEqual({
    rewind: await codeOf(client.rewind("main", { expect: a, to: a, keepAs: "kept" })),
    move: await codeOf(client.moveBranch("main", { expect: a, to: a })),
    missing: await codeOf(client.diff("nothing", "main")),
    big: await codeOf(client.commit({ expect: b, message: "big", changes: {}, bytes: { big: "A".repeat(32 << 20) } })),
    branches: await client.branches(),
  }, {
    rewind: `ConflictError: refs/heads/main moved: expected ${a}, is ${b}`,
    move: `ConflictError: refs/heads/main moved: expected ${a}, is ${b}`,
    missing: "NotFoundError: no commit at nothing",
    big: "LimitError: the commit comes to 33554533 bytes sent, over the 33488896 one RivetKit message takes: commit fewer files at once",
    branches: [{ name: "main", ref: "refs/heads/main", oid: b }],
  });
});

it("a RivetKit error of its own, the actor not found, comes back unchanged and still recognised, while the store's own not_found becomes NotFoundError", async () => {
  const missing = new RivetError("actor", "not_found", "Actor not found");
  const unwrapped = await unwrapStoreError(Promise.reject(missing)).catch((e: Error) => e);
  const store = await codeOf(unwrapStoreError(Promise.reject(new RivetError("user", "not_found", "no commit at x"))));

  assert.deepEqual({ same: unwrapped === missing, recognised: isActorNotFound(unwrapped), store }, { same: true, recognised: true, store: "NotFoundError: no commit at x" });
});

function packagesImported(entries: string[]): string[] {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const next = [...entries];

  for (let file = next.pop(); file !== undefined; file = next.pop()) {
    if (seen.has(file)) continue;

    seen.add(file);

    for (const [, from = ""] of readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").matchAll(/^(?:import|export) .*? from "([^"]+)";$/gms)) {
      if (from.startsWith("./")) next.push(from.slice(2).replace(/\.js$/, ".ts"));
      else packages.add(from);
    }
  }

  return [...packages].sort();
}

it("the workspace actor, its client and the admission it is built with import nothing of Artifacts or the app host", () => {
  assert.deepEqual(packagesImported(["workspace.ts", "workspace-client.ts", "admission.ts"]), [
    "grove-git", "grove-store", "grove-store/errors", "node:crypto", "rivetkit", "rivetkit/client", "rivetkit/db",
  ]);
});

function forkable(answers: (Error | null)[]) {
  const forks: [string, string[]][] = [];

  const actors: WorkspaceActors = {
    get: ([name = ""]: string[]) => ({ resolve: async () => `id-${name}` }),
    fork: async (actorId, { key }) => {
      forks.push([actorId, key]);

      const answer = answers.shift() ?? null;

      if (answer !== null) throw answer;

      return {};
    },
  };

  return { actors, forks };
}

it("a workspace forks by Rivet's actor fork of its own actor, retried while Rivet is overloaded, and a fork too deep or onto a taken name is refused", async () => {
  const landed = forkable([new RivetError("guard", "overloaded", "overloaded"), null]);
  const deep = forkable([new RivetError("actor", "fork_too_deep", "too deep")]);
  const taken = forkable([new RivetError("actor", "duplicate_key", "duplicate key")]);

  await forkWorkspace(landed.actors, "a", "b");

  const refusal = (p: Promise<void>) => p.then(() => "landed", (e: Error) => `${e instanceof LimitError ? "LimitError" : e instanceof ConflictError ? "ConflictError" : "other"}: ${e.message}`);

  assert.deepEqual({
    landed: landed.forks,
    deep: await refusal(forkWorkspace(deep.actors, "a", "b")),
    taken: await refusal(forkWorkspace(taken.actors, "a", "b")),
  }, {
    landed: [["id-a", ["b"]], ["id-a", ["b"]]],
    deep: "LimitError: workspace a is 16 forks deep, Rivet's fork depth: it can't be forked",
    taken: "ConflictError: workspace b moved: expected none, is id-b",
  });
});

it("concurrent workspace readers wait for one durable save and a failed save is retried", async () => {
  let saves = 0;
  const pending = Promise.withResolvers<void>();

  const { actions, ctx } = await workspace(undefined, async () => {
    if (++saves === 1) await pending.promise;
  });

  const first = codeOf(actions.readToken(ctx));
  const second = codeOf(actions.readToken(ctx));

  pending.reject(new Error("save failed"));
  assert.deepEqual(await Promise.all([first, second]), ["Error: save failed", "Error: save failed"]);
  const saved = await actions.readToken(ctx);

  assert.deepEqual([saves, await actions.readToken(ctx) === saved], [2, true]);
});

const V2_ADVERTISEMENT = "001e# service=git-upload-pack\n0000000eversion 2\n0014agent=grove/0.1\n0013ls-refs=unborn\n000afetch\n0017object-format=sha1\n0000";

it("a workspace serves git's upload-pack to its own read token alone, which a fork does not inherit, and never receive-pack: its advertisement is refused and its path is not one of the workspace's", async () => {
  const { actions, ctx, onRequest } = await workspace();
  const fork = { ...ctx, key: ["ws-fork"], state: { ...ctx.state }, vars: { repo: null } };

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  const token = await actions.readToken(ctx);
  const forkToken = await actions.readToken(fork);

  const answer = async (c: typeof ctx, offered: string | null, path = "/info/refs?service=git-upload-pack", method = "GET") => {
    const headers: Record<string, string> = offered === null ? { "git-protocol": "version=2" } : { "git-protocol": "version=2", "x-grove-token": offered };
    const res = await onRequest(c, new Request(new URL(path, "http://actor"), { method, headers }));

    return [res.status, await res.text()];
  };

  assert.deepEqual({
    again: (await actions.readToken(ctx)) === token,
    forkHasItsOwn: forkToken !== token,
    own: await answer(ctx, token),
    none: await answer(ctx, null),
    wrong: await answer(ctx, `${token}x`),
    forks: await answer(ctx, forkToken),
    sourceOnFork: await answer(fork, token),
    forkOwn: await answer(fork, forkToken),
    receiveAdvertisement: await answer(ctx, token, "/info/refs?service=git-receive-pack"),
    receivePack: await answer(ctx, token, "/git-receive-pack", "POST"),
  }, {
    again: true,
    forkHasItsOwn: true,
    own: [200, V2_ADVERTISEMENT],
    none: [401, "authentication required\n"],
    wrong: [401, "authentication required\n"],
    forks: [401, "authentication required\n"],
    sourceOnFork: [401, "authentication required\n"],
    forkOwn: [200, V2_ADVERTISEMENT],
    receiveAdvertisement: [403, "token is read-only\n"],
    receivePack: [404, "not found\n"],
  });
});

it("a workspace's requests are matched by their whole path after RivetKit's /request and by method: a known path asked with another method is 405 naming the one it takes, and a path that only ends like one is 404", async () => {
  const { actions, ctx, onRequest } = await workspace();

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  const answer = async (method: string, path: string) => {
    const res = await onRequest(ctx, new Request(new URL(path, "http://actor"), { method, body: method === "POST" ? "" : null }));

    const text: string[] = [];

    for await (const chunk of res.body ?? []) text.push(Buffer.from(chunk).toString());

    return [method, path, res.status, res.headers.get("allow"), text.join("")];
  };

  assert.deepEqual(await Promise.all([
    answer("GET", "/request/read?ref=main&path=a"),
    answer("POST", "/read?ref=main&path=a"),
    answer("GET", "/read-many?ref=main"),
    answer("DELETE", "/export?ref=main"),
    answer("GET", "/git-upload-pack"),
    answer("GET", "/other/read?ref=main&path=a"),
    answer("GET", "/request/readx"),
  ]), [
    ["GET", "/request/read?ref=main&path=a", 200, null, '{"size":1}\na{"done":true}\n'],
    ["POST", "/read?ref=main&path=a", 405, "GET", "method not allowed\n"],
    ["GET", "/read-many?ref=main", 405, "POST", "method not allowed\n"],
    ["DELETE", "/export?ref=main", 405, "GET", "method not allowed\n"],
    ["GET", "/git-upload-pack", 405, "POST", "method not allowed\n"],
    ["GET", "/other/read?ref=main&path=a", 404, null, "not found\n"],
    ["GET", "/request/readx", 404, null, "not found\n"],
  ]);
});

it("a branch is made, moved and deleted through the workspace actor, each announced, each refused as a conflict when its expect is stale, and a rewind's kept branch deletes", async () => {
  const { actions, ctx, moved } = await workspace();
  const { commit: a } = await actions.commit(ctx, { expect: null, message: "1", changes: { f: "1" }, bytes: {} });
  const { commit: b } = await actions.commit(ctx, { expect: a, message: "2", changes: { f: "2" }, bytes: {} });

  await actions.rewind(ctx, "main", { expect: b, to: a, keepAs: "before-rewind-1" });
  moved.length = 0;

  assert.deepEqual({
    created: await actions.createBranch(ctx, "side", a),
    taken: await codeOf(actions.createBranch(ctx, "side", b)),
    moved: await actions.moveBranch(ctx, "side", { expect: a, to: b }),
    staleMove: await codeOf(actions.moveBranch(ctx, "side", { expect: a, to: a })),
    staleDelete: await codeOf(actions.deleteBranch(ctx, "side", a)),
    deleted: await actions.deleteBranch(ctx, "side", b),
    keptDeleted: await actions.deleteBranch(ctx, "before-rewind-1", b),
    branches: await actions.branches(ctx),
    announced: moved,
  }, {
    created: { name: "refs/heads/side", from: null, to: a },
    taken: `conflict: refs/heads/side moved: expected none, is ${a}`,
    moved: { name: "refs/heads/side", from: a, to: b },
    staleMove: `conflict: refs/heads/side moved: expected ${a}, is ${b}`,
    staleDelete: `conflict: refs/heads/side moved: expected ${a}, is ${b}`,
    deleted: { name: "refs/heads/side", from: b, to: null },
    keptDeleted: { name: "refs/heads/before-rewind-1", from: b, to: null },
    branches: [{ name: "main", ref: "refs/heads/main", oid: a }],
    announced: [
      { branch: "refs/heads/side", from: null, to: a },
      { branch: "refs/heads/side", from: a, to: b },
      { branch: "refs/heads/side", from: b, to: null },
      { branch: "refs/heads/before-rewind-1", from: b, to: null },
    ],
  });
});

it("returning or throwing into the client's export before asking for a file cancels the answer and returns its room", async () => {
  const admission = new Admission(2 ** 30);
  const { client } = await workspace(admission);

  await client.commit({ expect: null, message: "one", changes: { a: "abc", b: "def" }, bytes: {} });

  const first = await client.exportFiles("main");
  const open = admission.used > 0;

  await first.files.return(undefined);
  await setImmediate();

  const returned = admission.used;
  const second = await client.exportFiles("main");
  const reason = new Error("stopped");

  await assert.rejects(second.files.throw(reason), reason);
  await setImmediate();
  assert.deepEqual({ open, returned, thrown: admission.used }, { open: true, returned: 0, thrown: 0 });
});

it("the workspace reserves the store's working memory during each read and shrinks to the answer before sending", async () => {
  const admission = new Admission(2 ** 30);
  const during: number[] = [];

  class Observed extends Repository {
    override async read(ref: string, path: string) {
      during.push(admission.used);

      return super.read(ref, path);
    }
    override async readMany(ref: string, paths: string[]) {
      during.push(admission.used);

      return super.readMany(ref, paths);
    }
    override async exportFiles(ref: string, dir = "") {
      during.push(admission.used);

      return super.exportFiles(ref, dir);
    }
  }

  const repo = new Observed(memorySql());
  const until = { signal: new AbortController().signal, idleMs: 30_000 };

  await repo.init({ defaultBranch: "main" });
  await repo.commit({ expect: null, message: "one", changes: { a: "abc" } });

  const req = new Request("http://actor/read-many", { method: "POST", body: "a\0" });
  const sending: number[] = [];

  for (const plan of [() => readPlan(repo, "main", "a"), async () => readManyPlan(repo, "main", req, admission), async () => exportPlan(repo, "main", "", defaultLimits)]) {
    const answer = await held(admission, until, plan);

    sending.push(admission.used);
    await answer.text();
  }

  assert.deepEqual({ during, sending, after: admission.used }, {
    during: [65554, 496 << 20, (192 << 20) + 65536], sending: [65539, 65795, (192 << 20) + 65536], after: 0,
  });
});
