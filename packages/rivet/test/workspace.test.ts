import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Admission, ConflictError, type ExportedFile, type GcOutcome, LimitError, Repository, defaultLimits } from "grove-store";
import { memorySql } from "grove-store/testing";
import { RivetError } from "rivetkit";
import { repoActor } from "../src/repo.js";
import type { BranchMoved, UpkeepCtx } from "../src/upkeep.js";
import {
  type WorkspaceActors, type WorkspaceRequests, exportWorkspaceFiles, forkWorkspace, readWorkspaceFile, readWorkspaceFiles, workspaceActor,
} from "../src/workspace.js";

const BIN = "b769bc26c4bf7ffbb8b5e1ae9f752c6946331ac4";
const UPPER_A = "f70f10e4db19068f79bc43844b49f3eece45c4e8";

async function workspace() {
  const { actions, onRequest } = workspaceActor(new Admission(2 ** 30), defaultLimits).config;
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
  const ctx = { ...context, db, key: ["ws"], vars: { repo: null } } as UpkeepCtx & Parameters<typeof actions.commit>[0] & Parameters<typeof onRequest>[0];

  const requests: WorkspaceRequests = {
    fetch: async (input, init) => {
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

      return answer;
    },
  };

  return { actions, ctx, requests, moved, alarms };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "landed", (e: Error) => (RivetError.isRivetError(e) ? `${e.code}: ${e.message}` : e.message));

async function exported(requests: WorkspaceRequests, ref: string, dir?: string) {
  const { commit, files } = await exportWorkspaceFiles(requests, ref, dir);
  const all: ExportedFile[] = [];

  for await (const file of files) all.push(file);

  return { commit, files: all };
}

it("the workspace actor commits files and reads them back as the store does, the bytes whole through its requests", async () => {
  const { actions, ctx, requests, moved } = await workspace();
  const first = await actions.commit(ctx, { expect: null, message: "start", changes: { "a.txt": "a\n", "dir/b.txt": "b\n" }, bytes: { "dir/bin": "AID/" } });
  const second = await actions.commit(ctx, { expect: first.commit, message: "next", changes: { "a.txt": "A\n", "dir/b.txt": null }, bytes: {} });

  assert.deepEqual({
    moved,
    read: await readWorkspaceFile(requests, "main", "a.txt"),
    absent: await readWorkspaceFile(requests, "main", "none"),
    readMany: await readWorkspaceFiles(requests, first.commit, ["a.txt", "dir/bin", "none"]),
    list: await actions.list(ctx, "main", "dir"),
    stat: await actions.stat(ctx, "main", "a.txt"),
    filePaths: await actions.filePaths(ctx, "main"),
    exported: await exported(requests, first.commit, "dir"),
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
  const { actions, ctx, requests } = await workspace();
  const [x, y, z] = [Buffer.alloc(8 << 20, 1), Buffer.alloc(8 << 20, 2), Buffer.alloc(8 << 20, 3)];
  const { commit } = await actions.commit(ctx, { expect: null, message: "big", changes: {}, bytes: { x: x.toString("base64"), y: y.toString("base64"), z: z.toString("base64") } });

  assert.deepEqual(await exported(requests, "main"), {
    commit,
    files: [{ path: "x", mode: "100644", bytes: x }, { path: "y", mode: "100644", bytes: y }, { path: "z", mode: "100644", bytes: z }],
  });
});

it("an export its caller stops reading releases the workspace, so gc deferred while it was open then runs", async () => {
  const { actions, ctx, requests } = await workspace();

  await actions.commit(ctx, { expect: null, message: "two", changes: { a: "a", b: "b" }, bytes: {} });

  const { files } = await exportWorkspaceFiles(requests, "main");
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

it("a store error reaches a request's caller with the action's code and message, and paths over 32 MiB are refused as a limit", async () => {
  const { actions, ctx, requests } = await workspace();
  const long = "a".repeat(4097);

  await actions.commit(ctx, { expect: null, message: "one", changes: { a: "a" }, bytes: {} });

  assert.deepEqual({
    read: await codeOf(readWorkspaceFile(requests, "main", long)),
    readMany: await codeOf(readWorkspaceFiles(requests, "main", ["a", long])),
    readManyPaths: await codeOf(readWorkspaceFiles(requests, "main", Array.from({ length: 8193 }, () => "a".repeat(4096)))),
    export: await codeOf(exportWorkspaceFiles(requests, "nothing")),
  }, {
    read: `invalid_input: ${"a".repeat(100)}…: a path is at most 4096 bytes`,
    readMany: `invalid_input: ${"a".repeat(100)}…: a path is at most 4096 bytes`,
    readManyPaths: "limit: the paths come to over 32 MiB, the most one readMany takes",
    export: "not_found: no commit at nothing",
  });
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
