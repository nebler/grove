// The lifecycle's races, each one schedule forced with the paused host.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRepo, deleteRepo, forkRepo } from "../src/flows.js";
import { createOpts, forkOpts } from "../src/input.js";
import { LEASE_MS } from "../src/namespace.js";
import { code, repoOf, setup, withSource, withTwoSources } from "./fake-host.js";
import { callBudget, FencedError } from "grove-store";

// Each race below is one schedule forced with the paused host: the interleaving that broke the
// lifecycle before operations, incarnations and leases (review 2026-11-16, findings 1, 6, 10).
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
    assert.deepEqual(await ns.checkToken(again.repo.id, again.token.plaintext), { read: true, write: true });
  });

  it("a delete can't overtake a make under way; the make finishes whole", async () => {
    const { ns, host } = await setup();
    const paused = host.pause("init");
    const making = createRepo(ns, host, "r", createOpts({}));

    await paused.reached;
    await assert.rejects(deleteRepo(ns, host, "r"), code("FORK_IN_PROGRESS"));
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

  it("a retry resumes only the same request, with what was recorded", async () => {
    const s = await withTwoSources();
    const a = (await s.ns.get("a")).id;

    s.host.failNext = "seal";
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({ readOnly: true })), /seal crashed/);

    const f = await forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({ readOnly: true }));

    assert.equal(s.host.forks.length, 2);
    assert.ok(s.host.forks.every((call) => call.from === a && call.to === f.repo.id && call.policy.readOnly), JSON.stringify(s.host.forks));
    assert.equal(f.repo.source, "artifacts:default/a");
    assert.equal(f.repo.read_only, 1);
  });

  it("a failed make holds no name: get and list don't show it, another request replaces it, and a fork whose source is gone leaves the name free", async () => {
    const s = await withTwoSources();

    s.host.failNext = "seal";
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({})), /seal crashed/);

    const failed = [...s.host.repos.keys()].at(-1) ?? "";

    await deleteRepo(s.ns, s.host, "a");
    await assert.rejects(s.ns.get("x"), code("NOT_FOUND"));
    assert.deepEqual((await s.ns.list({ limit: 10, cursor: null })).repos.map((r) => r.name), ["b"]);
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({})), code("NOT_FOUND"), "its source is gone");

    const other = await forkRepo(s.ns, s.host, "default", "b", "x", forkOpts({}));

    assert.equal(other.repo.source, "artifacts:default/b");
    assert.equal(s.host.repos.has(failed), false, "the failed fork's incarnation is destroyed");
    assert.deepEqual(await s.ns.doomed(), []);

    s.host.failNext = "init";
    await assert.rejects(createRepo(s.ns, s.host, "y", createOpts({})), /init crashed/);
    assert.equal((await createRepo(s.ns, s.host, "y", createOpts({ description: "another" }))).repo.description, "another");
  });

  it("a make whose runner holds its lease refuses other requests for the name", async () => {
    const s = await withTwoSources();
    const paused = s.host.pause("fork");
    const making = forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({}));

    await paused.reached;
    await assert.rejects(forkRepo(s.ns, s.host, "default", "b", "x", forkOpts({})), code("ALREADY_EXISTS"));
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

  it("a make whose runner died is FORK_IN_PROGRESS until its lease lapses, then its retry resumes it", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const s = await withTwoSources();
    const a = await s.ns.get("a");
    const intent = { description: a.description, defaultBranch: a.default_branch, readOnly: false, fork: { source: "artifacts:default/a", sourceId: a.id, defaultBranchOnly: true } };

    // A runner (a Worker, in OpenOrange) began the fork and died: nothing will finish or abandon it.
    await s.ns.begin("x", "fork", intent);
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({})), code("FORK_IN_PROGRESS"));
    t.mock.timers.tick(LEASE_MS + 1);
    assert.equal((await forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({}))).repo.state, "ready");
  });
});

// The races of review 2026-11-17b (Sol 1; Opus N4), each forced the same way.
describe("lifecycle races: fenced host writes", () => {
  it("a runner overtaken while its fork waits to apply its policy writes nothing after the retry finished", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const s = await withSource();
    const paused = s.host.pause("seal");
    const stale = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;
    t.mock.timers.tick(LEASE_MS + 1);

    const retry = await forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));
    const fork = await repoOf(s, "f");
    const { commit } = await fork.commit({ branch: "feature", changes: { b: "2" }, message: "made after the fork was ready" }, callBudget(fork.limits));

    paused.release();
    await assert.rejects(stale, FencedError);
    assert.equal(retry.repo.state, "ready");
    assert.equal(await fork.resolve("feature", callBudget(fork.limits)), commit, "the stale runner's keep-only-main never landed");
    assert.equal((await s.ns.get("f")).id, retry.repo.id);

    // Sealing retired the retry's fence too: a late repeat of its own write is refused.
    const fence = s.host.forks.at(-1)?.policy.fence ?? 0;

    await assert.rejects(fork.seal({ readOnly: false, defaultBranchOnly: true }, fence), FencedError);
    assert.equal(await fork.resolve("feature", callBudget(fork.limits)), commit);
  });

  it("a stale copy runner's pages and policy land nothing once a later runner has written", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const s = await withSource();

    s.host.depth.set((await s.ns.get("src")).id, 16);

    const paused = s.host.pause("seal");
    const stale = forkRepo(s.ns, s.host, "default", "src", "c", forkOpts({ defaultBranchOnly: false }));

    await paused.reached;
    t.mock.timers.tick(LEASE_MS + 1);
    assert.equal((await forkRepo(s.ns, s.host, "default", "src", "c", forkOpts({ defaultBranchOnly: false }))).mode, "copy");
    paused.release();
    await assert.rejects(stale, FencedError);

    const copy = await repoOf(s, "c");
    const staleFence = s.host.forks[0]?.policy.fence ?? 0;

    await assert.rejects(copy.copyFrom((await s.ns.get("src")).id, staleFence), FencedError);
    assert.deepEqual([...(await copy.refs(callBudget(copy.limits))).keys()], ["refs/heads/feature", "refs/heads/main"]);
  });

  it("a fork the host takes longer than a lease over keeps its lease: a delete meanwhile is FORK_IN_PROGRESS", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });

    const s = await withSource();
    const paused = s.host.pause("fork");
    const making = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;

    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(LEASE_MS / 3);
      // The renewal's statements run on real promises: let them land.
      await new Promise((r) => setImmediate(r));
    }

    await assert.rejects(deleteRepo(s.ns, s.host, "f"), code("FORK_IN_PROGRESS"));
    paused.release();
    assert.equal((await making).repo.state, "ready");
  });
});


// Review 2026-11-17e: Sol 4 (a lapsed lease could still finish), Opus S2 (a copy of a source
// deleted under it was made ready, empty).
describe("lifecycle: a make ends only while its runner holds it", () => {
  it("a runner whose lease lapsed can't finish or renew: its make stays unready until a retry takes it over", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const s = await withSource();
    const paused = s.host.pause("fork");
    const stalled = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;
    t.mock.timers.tick(LEASE_MS + 1);
    paused.release();
    await assert.rejects(stalled, code("INTERNAL_ERROR"));
    await assert.rejects(s.ns.get("f"), code("NOT_FOUND"));
    assert.equal((await forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}))).repo.state, "ready", "the retry resumes it");
  });

  it("a fork copied from a source deleted under it (OpenOrange empties a deleted repo in place) fails NOT_FOUND; nothing is ready", async () => {
    const s = await withSource();

    s.host.wipes = true;
    s.host.depth.set((await s.ns.get("src")).id, 16);

    const paused = s.host.pause("copy");
    const forking = forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({}));

    await paused.reached;
    assert.equal(await deleteRepo(s.ns, s.host, "src"), true);
    paused.release();
    await assert.rejects(forking, code("NOT_FOUND"));
    await assert.rejects(s.ns.get("f"), code("NOT_FOUND"));
  });
});
