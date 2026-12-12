import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LocalWatch, Releases } from "grove-releases";
import { BusyError, ConflictError } from "grove-store";
import { RivetError, UserError } from "rivetkit";
import type { AppRefs } from "../src/app.js";
import { action } from "../src/artifacts-errors.js";
import { runStoreAction } from "../src/errors.js";
import { type AppActors, RivetHost, RivetWatch } from "../src/releases.js";
import { decodeWireCommit, encodeWireCommit } from "../src/wire-commit.js";
import type { BranchMoved } from "../src/upkeep.js";

type Status = "idle" | "connecting" | "connected" | "disconnected";

class FakeConn {
  disposed = false;
  readonly #moved = new Set<(e: BranchMoved) => void>();
  readonly #opened = new Set<() => void>();
  readonly #statuses = new Set<(s: Status) => void>();

  on(_: "branchMoved", callback: (e: BranchMoved) => void) {
    this.#moved.add(callback);

    return () => this.#moved.delete(callback);
  }

  onOpen(callback: () => void) {
    this.#opened.add(callback);

    return () => this.#opened.delete(callback);
  }

  onStatusChange(callback: (s: Status) => void) {
    this.#statuses.add(callback);

    return () => this.#statuses.delete(callback);
  }

  async dispose() {
    this.disposed = true;
  }

  open() {
    this.status("connected");

    for (const f of this.#opened) f();
  }

  status(s: Status) {
    for (const f of this.#statuses) f(s);
  }

  moved(branch: string) {
    for (const f of this.#moved) f({ branch, from: null, to: "c" });
  }
}

const unused = (): never => {
  throw new Error("not called here");
};

function host(forks: ((refs: Map<string, AppRefs>, unreadable: Set<string>, to: string) => void)[]) {
  const refs = new Map<string, AppRefs>([["app", { source: "s1", releases: "r1", active: "r1" }]]);
  const unreadable = new Set<string>();
  const conns: FakeConn[] = [];

  const readable = (id: string) => {
    const r = refs.get(id);

    if (r === undefined || unreadable.has(id)) throw new RivetError("actor", "internal_error", "unreadable");

    return r;
  };

  const handle = (id: string): ReturnType<AppActors["get"]> => ({
    resolve: async () => {
      if (!refs.has(id)) throw new RivetError("actor", "not_found", `no actor ${id}`);

      return `actor-${id}`;
    },
    connect: () => {
      assert.equal(conns.filter((c) => !c.disposed).length, 0, "two connections at once");

      const c = new FakeConn();

      conns.push(c);

      return c;
    },
    resolveRef: async (ref) => {
      const { source, releases, active } = readable(id);

      return new Map([["refs/heads/source", source], ["refs/heads/releases", releases], ["refs/heads/active", active]]).get(ref) ?? null;
    },
    appRefs: async () => ({ ...readable(id) }),
    commit: unused,
    updateRefs: unused,
    read: unused,
    inHistory: unused,
    files: unused,
    log: unused,
    diff: unused,
  });

  const apps: AppActors = {
    get: ([id = ""]: string[]) => handle(id),
    getOrCreate: ([id = ""]: string[]) => handle(id),
    fork: async (_: string, { key: [to = ""] }: { key: string[] }) => {
      forks.shift()?.(refs, unreadable, to);

      return {};
    },
  };

  return { releases: new Releases(new RivetHost(apps), new LocalWatch(), { maxRequestBytes: 1, maxResponseBytes: 1 }), watch: new RivetWatch(apps), conns };
}

const overloaded = () => new RivetError("guard", "overloaded", "overloaded");
const duplicate = () => new RivetError("actor", "duplicate_key", "duplicate key");

function copy(refs: Map<string, AppRefs>, to: string) {
  const app = refs.get("app");

  assert.ok(app);
  refs.set(to, { ...app });
}

describe("remix on Rivet", () => {
  it("a remix onto an id someone else created after remix looked: a conflict, though it is a copy", async () => {
    const { releases } = host([
      (refs, _, to) => {
        copy(refs, to);
        throw duplicate();
      },
    ]);

    await assert.rejects(releases.remix("app", "fork"), ConflictError);
  });

  it("an overloaded try that made the child, then duplicate_key: the remix succeeded", async () => {
    const { releases } = host([
      (refs, _, to) => {
        copy(refs, to);
        throw overloaded();
      },
      () => {
        throw duplicate();
      },
    ]);

    await releases.remix("app", "fork");
  });

  it("an overloaded try that made nothing, then a publish made the target, then duplicate_key: a conflict", async () => {
    const { releases } = host([
      () => {
        throw overloaded();
      },
      (refs, _, to) => {
        refs.set(to, { source: null, releases: "p1", active: "p1" });
        throw duplicate();
      },
    ]);

    await assert.rejects(releases.remix("app", "fork"), ConflictError);
  });

  it("an overloaded try, then duplicate_key, and the target's refs can't be read: a conflict", async () => {
    const { releases } = host([
      (refs, unreadable, to) => {
        copy(refs, to);
        unreadable.add(to);
        throw overloaded();
      },
      () => {
        throw duplicate();
      },
    ]);

    await assert.rejects(releases.remix("app", "fork"), ConflictError);
  });
});

const RETRY_MS = 2000;
const FIRST_TRY_MS = 20_000;

describe("RivetWatch", () => {
  it("each open calls `changed`, as does a move of active; RivetKit giving up after a live connection: the watch connects again and its open calls `changed`", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const { watch, conns } = host([]);
    let changed = 0;
    const watching = watch.watch("app", () => changed++);
    const [first] = conns;

    assert.ok(first);
    first.open();

    const unsubscribe = await watching;

    assert.equal(changed, 1);
    first.moved("refs/heads/active");
    first.moved("refs/heads/source");
    assert.equal(changed, 2);

    first.status("disconnected");
    first.status("idle");
    assert.equal(first.disposed, true);
    t.mock.timers.tick(RETRY_MS - 1);
    assert.equal(conns.length, 1);
    t.mock.timers.tick(1);
    assert.equal(conns.length, 2);
    conns[1]?.open();
    assert.equal(changed, 3);
    unsubscribe();
    assert.equal(conns[1]?.disposed, true);
  });

  it("a first attempt that fails resolves the watch while RivetKit tries again; the later open calls `changed`", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const { watch, conns } = host([]);
    let changed = 0;
    const watching = watch.watch("app", () => changed++);

    conns[0]?.status("disconnected");

    const unsubscribe = await watching;

    assert.equal(changed, 0);
    conns[0]?.open();
    assert.equal(changed, 1);
    assert.equal(conns.length, 1);
    unsubscribe();
  });

  it("a first attempt that says nothing resolves the watch when RivetKit gives it up, 20 s on", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const { watch, conns } = host([]);
    let resolved = false;
    const watching = watch.watch("app", () => {}).then((u) => ((resolved = true), u));

    t.mock.timers.tick(FIRST_TRY_MS - 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(resolved, false);
    t.mock.timers.tick(1);

    const unsubscribe = await watching;

    unsubscribe();
    assert.equal(conns[0]?.disposed, true);
  });

  it("unsubscribe while a retry is pending leaves no timer and no connection; a disposed connection's late events do nothing", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const { watch, conns } = host([]);
    let changed = 0;
    const watching = watch.watch("app", () => changed++);
    const [first] = conns;

    assert.ok(first);

    first.status("disconnected");
    first.status("idle");

    const unsubscribe = await watching;

    unsubscribe();
    t.mock.timers.runAll();
    assert.equal(conns.length, 1);
    assert.ok(conns.every((c) => c.disposed));

    first.open();
    first.moved("refs/heads/active");
    first.status("idle");
    t.mock.timers.runAll();
    assert.equal(changed, 0);
    assert.equal(conns.length, 1);
  });

  it("after unsubscribe, a live connection's events do nothing", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const { watch, conns } = host([]);
    let changed = 0;
    const watching = watch.watch("app", () => changed++);

    conns[0]?.open();
    (await watching)();
    conns[0]?.moved("refs/heads/active");
    conns[0]?.open();
    assert.equal(changed, 1);
  });
});

describe("app actor store error boundary", () => {
  it("a commit's text, bytes, modes and deletions cross the app actor's wire as they were given", () => {
    const changes = {
      "a.txt": "a\n",
      "b.bin": Buffer.from([1, 2]),
      "run.sh": { mode: "100755" as const, content: "#!/bin/sh\n" },
      link: { mode: "120000" as const, content: Buffer.from("a.txt") },
      gone: null,
    };

    assert.deepEqual(decodeWireCommit(JSON.parse(JSON.stringify(encodeWireCommit({ expect: "any", message: "m", changes })))), { expect: "any", message: "m", changes });
  });

  it("a conflict leaves the app actor and the repo and namespace actors in one shape: the ref, the tip expected and the tip found", async () => {
    const conflict = async () => {
      throw new ConflictError("refs/heads/main", null, "c".repeat(40));
    };

    const thrown = async (run: Promise<never>) => {
      const e: Error = await run.catch((caught: Error) => caught);

      return e instanceof UserError ? [e.code, e.message, e.metadata] : e;
    };

    const expected = ["conflict", `refs/heads/main moved: expected none, is ${"c".repeat(40)}`, { ref: "refs/heads/main", expected: null, current: "c".repeat(40) }];

    assert.deepEqual([await thrown(runStoreAction(conflict)), await thrown(action(conflict))], [expected, expected]);
  });

  it("an app commit over one RivetKit message is refused as a limit before it is sent", async () => {
    const neverSent = (): ReturnType<AppActors["get"]> => ({
      resolve: unused, connect: unused, resolveRef: unused, appRefs: unused, commit: unused, updateRefs: unused, read: unused, inHistory: unused, files: unused, log: unused, diff: unused,
    });

    const nine = Buffer.alloc(9 << 20);
    const repo = await new RivetHost({ get: neverSent, getOrCreate: neverSent, fork: unused }).create("app");
    const refused = await repo.commit({ expect: null, message: "big", changes: { a: nine, b: nine, c: nine, d: nine } }).then(() => new Error("sent"), (e: Error) => e);

    assert.deepEqual([refused.constructor.name, refused.message], ["LimitError", "the commit comes to 50331741 bytes sent, over the 33488896 one RivetKit message takes: commit fewer files at once"]);
  });

  it("a BusyError crosses the actor boundary as busy, not limit, and unwraps back to BusyError", async () => {
    await assert.rejects(
      runStoreAction(async () => {
        throw new BusyError("server busy");
      }),
      (err: Error) => err instanceof UserError && err.code === "busy" && err.message === "server busy",
    );

    const busyHandle = (): ReturnType<AppActors["get"]> => ({
      resolve: async () => "actor-app",
      connect: unused,
      resolveRef: async () => {
        throw new RivetError("user", "busy", "server busy");
      },
      appRefs: unused,
      commit: unused,
      updateRefs: unused,
      read: unused,
      inHistory: unused,
      files: unused,
      log: unused,
      diff: unused,
    });

    const apps: AppActors = {
      get: busyHandle,
      getOrCreate: busyHandle,
      fork: unused,
    };

    const releases = new Releases(new RivetHost(apps), new LocalWatch(), { maxRequestBytes: 1, maxResponseBytes: 1 });

    await assert.rejects(releases.loadActiveRelease("app"), (err: Error) => err instanceof BusyError && err.message === "server busy");
  });
});
