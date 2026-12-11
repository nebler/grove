import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { createRepo, deleteRepo, finishDeletes, forkRepo } from "../src/flows.js";
import { createOpts, forkOpts } from "../src/input.js";
import { LEASE_MS } from "../src/namespace.js";
import { code, repoOf, setup, withSource, withTwoSources } from "./fake-host.js";
import { unlimited } from "grove-store";

describe("lifecycle races", () => {
  it("a delete paused in the host can't destroy a repo made later under the same name", async () => {
    const { ns, host } = await setup();

    await createRepo(ns, host, "r", createOpts({}));

    const paused = host.pause("destroy");
    const first = deleteRepo(ns, host, "r");

    await paused.reached;
    assert.equal(await deleteRepo(ns, host, "r"), false, "a second delete finds no repo");

    const again = await createRepo(ns, host, "r", createOpts({}));

    paused.release();
    assert.equal(await first, true);
    assert.equal((await ns.get("r")).id, again.repo.id);
    assert.ok(host.repos.has(again.repo.id));
    assert.deepEqual(await ns.gitRoute("r", again.token.plaintext), { id: again.repo.id, access: { read: true, write: true } });
  });

  it("a delete can't overtake a make under way; the make finishes whole", async () => {
    const { ns, host } = await setup();
    const paused = host.pause("init");
    const making = createRepo(ns, host, "r", createOpts({}));

    await paused.reached;
    await assert.rejects(deleteRepo(ns, host, "r"), code("CREATE_IN_PROGRESS"));
    await assert.rejects(ns.get("r"), code("CREATE_IN_PROGRESS"));
    paused.release();

    const made = await making;

    assert.ok(host.repos.has(made.repo.id));
    assert.equal((await ns.get("r")).id, made.repo.id);
  });

  it("a runner that lost its make to a delete changes nothing, and destroys what it made", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const { ns, host } = await setup();
    const paused = host.pause("init");
    const stale = createRepo(ns, host, "r", createOpts({}));

    await paused.reached;
    t.mock.timers.tick(LEASE_MS + 1);
    assert.equal(await deleteRepo(ns, host, "r"), true, "the lease lapsed: the delete takes over");
    paused.release();
    await assert.rejects(stale, code("INTERNAL_ERROR"));
    assert.equal(host.repos.size, 0, "what the stale runner made is destroyed");
    assert.deepEqual(await ns.doomed(), []);
    await assert.rejects(ns.get("r"), code("NOT_FOUND"));
  });

  it("a failed make is destroyed at once, and a retry starts over on a new incarnation", async () => {
    const s = await withTwoSources();

    s.host.failNext = "seal";
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({ readOnly: true })), /seal crashed/);

    const failed = [...s.host.repos.keys()];

    assert.equal(failed.length, 2, "only the sources are left");
    assert.deepEqual(await s.ns.doomed(), []);

    const f = await forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({ readOnly: true }));

    assert.equal(f.repo.source, "artifacts:default/a");
    assert.equal(f.repo.read_only, 1);
    assert.ok(s.host.repos.has(f.repo.id));
  });

  it("a failed make holds no name: get and list don't show it, another request takes the name, and a fork whose source is gone leaves the name free", async () => {
    const s = await withTwoSources();

    s.host.failNext = "seal";
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({})), /seal crashed/);
    await deleteRepo(s.ns, s.host, "a");
    await assert.rejects(s.ns.get("x"), code("NOT_FOUND"));
    assert.deepEqual((await s.ns.list({ limit: 10, cursor: null })).repos.map((r) => r.name), ["b"]);
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({})), code("NOT_FOUND"), "its source is gone");
    assert.equal((await forkRepo(s.ns, s.host, "default", "b", "x", forkOpts({}))).repo.source, "artifacts:default/b");

    s.host.failNext = "init";
    await assert.rejects(createRepo(s.ns, s.host, "y", createOpts({})), /init crashed/);
    assert.equal((await createRepo(s.ns, s.host, "y", createOpts({ description: "another" }))).repo.description, "another");
  });

  it("a make whose runner holds its lease refuses other requests for the name", async () => {
    const s = await withTwoSources();
    const paused = s.host.pause("fork");
    const making = forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({}));

    await paused.reached;
    await assert.rejects(forkRepo(s.ns, s.host, "default", "b", "x", forkOpts({})), code("FORK_IN_PROGRESS"));
    await assert.rejects(createRepo(s.ns, s.host, "x", createOpts({})), code("ALREADY_EXISTS"));
    await assert.rejects(s.ns.get("x"), code("FORK_IN_PROGRESS"));
    paused.release();
    assert.equal((await making).repo.state, "ready");
  });

  it("a renewal that fails once doesn't fail a make whose lease is still held", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });

    const s = await withSource();
    const renew = s.ns.renew.bind(s.ns);
    let failures = 1;

    s.ns.renew = async (o) => {
      if (failures-- > 0) throw new Error("the namespace blinked");

      return renew(o);
    };

    const paused = s.host.pause("fork");
    const making = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;

    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(LEASE_MS / 3);
      await new Promise((r) => setImmediate(r));
    }

    paused.release();
    assert.equal((await making).repo.state, "ready");
    assert.equal(failures, -1, "both renewals ran");
  });

  it("a fork the host takes longer than a lease over keeps its lease: a delete meanwhile is FORK_IN_PROGRESS", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });

    const s = await withSource();
    const paused = s.host.pause("fork");
    const making = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;

    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(LEASE_MS / 3);
      await new Promise((r) => setImmediate(r));
    }

    await assert.rejects(deleteRepo(s.ns, s.host, "f"), code("FORK_IN_PROGRESS"));
    paused.release();
    assert.equal((await making).repo.state, "ready");
  });

  it("abandon returns destroy for an unfinished or missing make and already-ready for a finished one", async () => {
    const { ns } = await setup();
    const intent = { description: null, defaultBranch: "main", readOnly: false, fork: null };
    const unfinished = await ns.begin("unfinished", "create", intent);

    assert.equal(await ns.abandon(unfinished), "destroy");
    assert.deepEqual(await ns.doomed(), [unfinished.id]);
    await ns.finishDelete(unfinished.id);
    assert.equal(await ns.abandon(unfinished), "destroy");
    assert.deepEqual(await ns.doomed(), [unfinished.id]);
    await ns.finishDelete(unfinished.id);

    const finished = await ns.begin("ready-repo", "create", intent);

    await ns.finish(finished);
    assert.equal(await ns.abandon(finished), "already-ready");
    assert.deepEqual(await ns.doomed(), []);
  });
});

describe("lifecycle: a lapsed make is replaced, never resumed", () => {
  it("a make whose runner died is FORK_IN_PROGRESS until its lease lapses; then a retry lands on a new id and the old one is destroyed", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const s = await withTwoSources();
    const a = await s.ns.get("a");

    const dead = await s.ns.begin("x", "fork", { description: null, defaultBranch: "main", readOnly: false, fork: { source: "artifacts:default/a", sourceId: a.id, defaultBranchOnly: true } });

    await s.host.init(dead.id, { defaultBranch: "main", readOnly: false });
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({})), code("FORK_IN_PROGRESS"));
    t.mock.timers.tick(LEASE_MS + 1);

    const retry = await forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({}));

    assert.notEqual(retry.repo.id, dead.id);
    assert.equal(s.host.repos.has(dead.id), false, "the lapsed incarnation is destroyed");
    assert.deepEqual(await s.ns.doomed(), []);
    await assert.rejects(s.ns.renew(dead), code("INTERNAL_ERROR"));
  });

  it("a make whose runner died is destroyed by the host's next recovery once its lease lapses, though nobody asks for its name", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const { ns, host } = await setup();
    const dead = await ns.begin("x", "create", { description: null, defaultBranch: "main", readOnly: false, fork: null });

    await host.init(dead.id, { defaultBranch: "main", readOnly: false });
    assert.deepEqual(await finishDeletes(ns, host), []);
    assert.equal(host.repos.has(dead.id), true, "its lease holds: its runner may be alive");
    t.mock.timers.tick(LEASE_MS + 1);
    assert.deepEqual(await finishDeletes(ns, host), []);
    assert.equal(host.repos.has(dead.id), false, "the lapsed incarnation is destroyed");
    assert.deepEqual(await ns.doomed(), []);
    await assert.rejects(ns.renew(dead), code("INTERNAL_ERROR"));
    await assert.rejects(ns.finish(dead), code("INTERNAL_ERROR"));
  });

  it("a stale runner's finish fails, and what it writes after the retry reaches nothing anyone addresses", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const s = await withSource();
    const paused = s.host.pause("seal");
    const stale = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;
    t.mock.timers.tick(LEASE_MS + 1);

    const retry = await forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({ defaultBranchOnly: false }));
    const fork = await repoOf(s, "f");

    paused.release();
    await assert.rejects(stale, code("INTERNAL_ERROR"));
    assert.equal((await s.ns.get("f")).id, retry.repo.id);
    assert.deepEqual([...(await fork.refs()).keys()], ["refs/heads/feature", "refs/heads/main"]);
    assert.deepEqual([...s.host.repos.keys()].sort(), [(await s.ns.get("src")).id, retry.repo.id].sort(), "the stale incarnation is destroyed");
    assert.deepEqual(await s.ns.doomed(), []);
  });

  it("a runner whose lease lapsed can't finish: its make is destroyed, and a retry starts over", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const s = await withSource();
    const paused = s.host.pause("fork");
    const stalled = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;
    t.mock.timers.tick(LEASE_MS + 1);
    paused.release();
    await assert.rejects(stalled, code("INTERNAL_ERROR"));
    await assert.rejects(s.ns.get("f"), code("NOT_FOUND"));
    assert.equal(s.host.repos.size, 1, "only the source is left");
    assert.equal((await forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}))).repo.state, "ready");
  });
});

describe("lifecycle: a fork past the host's depth is a clone", () => {
  it("a clone that fails after it was filled leaves no ready repo, and nothing of it", async () => {
    const s = await withSource();

    s.host.depth.set((await s.ns.get("src")).id, 16);
    s.host.failNext = "seal";
    await assert.rejects(forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({})), /seal crashed/);
    await assert.rejects(s.ns.get("f"), code("NOT_FOUND"));
    assert.equal(s.host.repos.size, 1, "only the source is left");

    const f = await forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({ defaultBranchOnly: false }));
    const clone = await repoOf(s, "f");

    assert.equal(f.mode, "clone");
    assert.deepEqual(await clone.refs(), await s.src.refs());
  });

  it("a source over the clone cap is refused with INVALID_INPUT, and nothing is left", async () => {
    const s = await withSource();

    await s.src.commit({ expect: "any", changes: { big: randomBytes(100_000) }, message: "100 KB" });
    s.host.depth.set((await s.ns.get("src")).id, 16);
    s.host.limits = { ...unlimited, maxPushBytes: 64 << 10 };
    await assert.rejects(forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({})), { ...code("INVALID_INPUT"), message: /too large to fork this deep/ });
    await assert.rejects(s.ns.get("f"), code("NOT_FOUND"));
    assert.equal(s.host.repos.size, 1, "only the source is left");
  });

  it("a clone of a source deleted under it (OpenOrange empties a deleted repo in place) fails NOT_FOUND; nothing is ready", async () => {
    const s = await withSource();

    s.host.wipes = true;
    s.host.depth.set((await s.ns.get("src")).id, 16);

    const paused = s.host.pause("clone");
    const forking = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;
    assert.equal(await deleteRepo(s.ns, s.host, "src"), true);
    paused.release();
    await assert.rejects(forking, code("NOT_FOUND"));
    await assert.rejects(s.ns.get("f"), code("NOT_FOUND"));
  });
});
