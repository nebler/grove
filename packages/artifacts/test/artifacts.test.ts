// Cloudflare Artifacts' rules: a Namespace on an in-memory SQLite, and the flows run against a
// fake host whose repos are real Repositories.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Repository } from "grove-store";
import { memorySql } from "grove-store/testing";
import { ArtifactsError } from "../src/errors.js";
import { type ForkOutcome, type RepoHost, applyForkPolicy, createRepo, deleteRepo, finishDeletes, forkRepo } from "../src/flows.js";
import { type ForkPolicy, checkName, checkTtl, createOpts, forkOpts, forkPolicy, listOpts } from "../src/input.js";
import { LEASE_MS, Namespace } from "../src/namespace.js";

type Step = "init" | "fork" | "copy" | "destroy";

interface Pause {
  /** Resolves once the paused call is there. */
  reached: Promise<void>;
  release: () => void;
}

/** Repos in memory, by incarnation id. A fork copies; one of a repo already `maxDepth` forks deep is refused. */
class FakeHost implements RepoHost {
  readonly repos = new Map<string, Repository>();
  readonly depth = new Map<string, number>();
  readonly forks: { from: string; to: string; policy: ForkPolicy }[] = [];
  failNext: Step | null = null;
  readonly #paused = new Map<Step, { reached: () => void; go: Promise<void> }>();

  constructor(readonly maxDepth = 16) {}

  /** The next call of `step` waits at its start until `release`; `reached` resolves once it is there. */
  pause(step: Step): Pause {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    this.#paused.set(step, { reached: reached.resolve, go: go.promise });

    return { reached: reached.promise, release: go.resolve };
  }

  async #at(step: Step) {
    const p = this.#paused.get(step);

    if (p) {
      this.#paused.delete(step);
      p.reached();
      await p.go;
    }

    if (this.failNext !== step) return;

    this.failNext = null;
    throw new Error(`${step} crashed`);
  }

  repo(id: string): Repository {
    const r = this.repos.get(id);

    assert.ok(r, `no repo ${id}`);

    return r;
  }

  async init(id: string, opts: { defaultBranch: string; readOnly: boolean }) {
    await this.#at("init");

    const r = this.repos.get(id) ?? new Repository(memorySql());

    await r.init(opts);
    this.repos.set(id, r);
  }

  async fork(from: string, to: string, policy: ForkPolicy): Promise<ForkOutcome> {
    this.forks.push({ from, to, policy });

    if (this.repos.has(to)) return "exists";

    if ((this.depth.get(from) ?? 0) >= this.maxDepth) return "too-deep";

    await this.#at("fork");
    // The policy travels as a host's fork input does (JSON), and the fork checks it on arrival.
    await this.copy(from, to, forkPolicy(JSON.parse(JSON.stringify(policy))), async () => {});
    this.depth.set(to, (this.depth.get(from) ?? 0) + 1);

    return "forked";
  }

  async copy(from: string, to: string, policy: ForkPolicy, keepAlive: () => Promise<void>) {
    await this.#at("copy");

    const target = this.repos.get(to) ?? new Repository(memorySql());

    await target.migrate();
    this.repos.set(to, target);

    for (let c = await target.copyFrom(from); c !== null;) {
      c = await target.importPage(await this.repo(from).exportPage(c));
      await keepAlive();
    }

    await applyForkPolicy(target, policy);
  }

  async destroy(id: string) {
    await this.#at("destroy");
    this.repos.delete(id);
  }
}

async function setup() {
  const ns = new Namespace(memorySql());

  await ns.migrate();

  return { ns, host: new FakeHost() };
}

/** The host's repo behind the ready repo `name`. */
const repoOf = async (s: { ns: Namespace; host: FakeHost }, name: string) => s.host.repo((await s.ns.get(name)).id);

/** What assert.throws and assert.rejects match an ArtifactsError of `c` by. */
const code = (c: string) => ({ name: "ArtifactsError", code: c });

describe("names and options", () => {
  it("takes Cloudflare's names and refuses others", () => {
    for (const ok of ["a", "My.Repo_1-x", "9", "a".repeat(63)]) assert.equal(checkName(ok), ok);

    for (const bad of ["", ".hidden", "-x", "a".repeat(64), "has space", "x.git", "a/b", 7]) {
      assert.throws(() => checkName(bad), code("INVALID_REPO_NAME"), String(bad));
    }
  });

  it("refuses unknown options and wrong types with INVALID_INPUT (10100)", () => {
    assert.throws(() => createOpts({ colour: "red" }), { ...code("INVALID_INPUT"), numericCode: 10100 });
    assert.throws(() => createOpts({ setDefaultBranch: "bad..name" }), code("INVALID_INPUT"));
    assert.throws(() => forkOpts({ readOnly: "yes" }), code("INVALID_INPUT"));
    assert.throws(() => listOpts({ limit: 0 }), code("INVALID_INPUT"));
    assert.throws(() => createOpts([1]), code("INVALID_INPUT"));
    assert.deepEqual(createOpts(undefined), { description: null, readOnly: false, defaultBranch: "main" });
    // Cloudflare's declaration: defaultBranchOnly defaults to true.
    assert.deepEqual(forkOpts(undefined), { description: null, readOnly: false, defaultBranchOnly: true });
    assert.equal(forkOpts({ defaultBranchOnly: false }).defaultBranchOnly, false);
  });

  it("takes token lifetimes from a minute to a year", () => {
    assert.equal(checkTtl(undefined), 86_400);
    assert.equal(checkTtl(60), 60);

    for (const bad of [59, 31_536_001, 1.5, "60"]) assert.throws(() => checkTtl(bad), code("INVALID_TTL"));
  });
});

describe("create, get, list, delete", () => {
  it("creates a repo with its settings and a write token; a second create is ALREADY_EXISTS (10201)", async () => {
    const s = await setup();
    const made = await createRepo(s.ns, s.host, "r", createOpts({ description: "d", setDefaultBranch: "trunk", readOnly: true }));

    assert.equal(made.repo.state, "ready");
    assert.match(made.token.plaintext, /^art_v1_/);
    assert.deepEqual(await (await repoOf(s, "r")).settings(), { defaultBranch: "trunk", readOnly: true });
    await assert.rejects(createRepo(s.ns, s.host, "r", createOpts({})), { ...code("ALREADY_EXISTS"), numericCode: 10201 });
  });

  it("finishes a create a crash interrupted when it is retried", async () => {
    const { ns, host } = await setup();

    host.failNext = "init";
    await assert.rejects(createRepo(ns, host, "r", createOpts({})), /init crashed/);
    await assert.rejects(ns.get("r"), code("NOT_FOUND"));
    assert.equal((await createRepo(ns, host, "r", createOpts({}))).repo.state, "ready");
  });

  it("lists ready repos in pages, with a total", async () => {
    const { ns, host } = await setup();

    for (const n of ["c", "a", "b"]) await createRepo(ns, host, n, createOpts({}));

    const first = await ns.list(listOpts({ limit: 2 }));
    const rest = await ns.list(listOpts({ limit: 2, cursor: first.cursor }));

    assert.deepEqual(first.repos.map((r) => r.name), ["a", "b"]);
    assert.equal(first.total, 3);
    assert.deepEqual(rest.repos.map((r) => r.name), ["c"]);
    assert.equal(rest.cursor, undefined);
  });

  it("deletes a repo and its tokens; false for none; a restart finishes an interrupted delete", async () => {
    const { ns, host } = await setup();
    const r = await createRepo(ns, host, "r", createOpts({}));
    const s = await createRepo(ns, host, "s", createOpts({}));

    assert.equal(await deleteRepo(ns, host, "r"), true);
    assert.equal(await deleteRepo(ns, host, "r"), false);
    await assert.rejects(ns.get("r"), code("NOT_FOUND"));
    assert.equal(await ns.checkToken(r.repo.id, r.token.plaintext), null);

    host.failNext = "destroy";
    await assert.rejects(deleteRepo(ns, host, "s"), /destroy crashed/);
    await assert.rejects(ns.get("s"), code("NOT_FOUND"));
    assert.equal((await createRepo(ns, host, "s", createOpts({}))).repo.state, "ready", "the name is free at once");
    await finishDeletes(ns, host);
    assert.deepEqual(await ns.doomed(), []);
    assert.equal(host.repos.has(s.repo.id), false);
  });
});

describe("fork", () => {
  async function withSource() {
    const s = await setup();

    await createRepo(s.ns, s.host, "src", createOpts({ description: "source" }));

    const src = await repoOf(s, "src");
    const { commit } = await src.commit({ changes: { a: "1" }, message: "1" });

    await src.updateRefs([{ name: "refs/heads/feature", expect: null, to: commit }]);

    return { ...s, src, commit };
  }

  it("forks with the source's refs; defaultBranchOnly and readOnly apply to the fork only", async () => {
    const s = await withSource();
    const f = await forkRepo(s.ns, s.host, "default", "src", "f", forkOpts({ defaultBranchOnly: true, readOnly: true }));
    const fork = await repoOf(s, "f");

    assert.equal(f.mode, "fork");
    assert.equal(f.repo.source, "artifacts:default/src");
    assert.equal(f.repo.description, "source");
    assert.deepEqual(await fork.refs(), new Map([["refs/heads/main", s.commit]]));
    assert.equal((await fork.settings()).readOnly, true);
    assert.deepEqual([...(await s.src.refs()).keys()], ["refs/heads/feature", "refs/heads/main"]);
    assert.deepEqual(await s.ns.checkToken(f.repo.id, f.token.plaintext), { read: true, write: false });
  });

  it("forks a missing repo: NOT_FOUND; onto a taken name: ALREADY_EXISTS", async () => {
    const { ns, host } = await withSource();

    await assert.rejects(forkRepo(ns, host, "default", "nope", "f", forkOpts({})), code("NOT_FOUND"));
    await assert.rejects(forkRepo(ns, host, "default", "src", "src", forkOpts({})), code("ALREADY_EXISTS"));
  });

  it("two forks onto one name at once: one wins, the other FORK_IN_PROGRESS (10303)", async () => {
    const { ns, host } = await withSource();
    const results = await Promise.allSettled([forkRepo(ns, host, "default", "src", "f", forkOpts({})), forkRepo(ns, host, "default", "src", "f", forkOpts({}))]);

    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.ok(results.some((r) => r.status === "rejected" && r.reason instanceof ArtifactsError && r.reason.code === "FORK_IN_PROGRESS" && r.reason.numericCode === 10303));
  });

  it("a fork the host refuses as too deep is a copy, and a chain goes on from it", async () => {
    const s = await withSource();
    const modes: string[] = [];
    let from = "src";

    for (let i = 1; i <= 18; i++) {
      modes.push((await forkRepo(s.ns, s.host, "default", from, `c${i}`, forkOpts({}))).mode);
      from = `c${i}`;
    }

    assert.deepEqual(modes, [...Array.from({ length: 16 }, () => "fork"), "copy", "fork"]);
    assert.equal(await (await repoOf(s, "c17")).copiedFrom(), (await s.ns.get("c16")).id);
    assert.equal(await (await repoOf(s, "c18")).resolve("main"), s.commit);
  });
});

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

    s.host.failNext = "fork";
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({ readOnly: true })), /fork crashed/);
    await assert.rejects(forkRepo(s.ns, s.host, "default", "b", "x", forkOpts({ readOnly: false })), code("ALREADY_EXISTS"));
    await assert.rejects(forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({ readOnly: false })), code("ALREADY_EXISTS"));

    const f = await forkRepo(s.ns, s.host, "default", "a", "x", forkOpts({ readOnly: true }));
    const a = (await s.ns.get("a")).id;

    assert.ok(s.host.forks.every((call) => call.from === a && call.policy.readOnly), JSON.stringify(s.host.forks));
    assert.equal(f.repo.source, "artifacts:default/a");
    assert.equal(f.repo.read_only, 1);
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

async function withTwoSources() {
  const s = await setup();

  for (const name of ["a", "b"]) {
    await createRepo(s.ns, s.host, name, createOpts({}));
    await (await repoOf(s, name)).commit({ changes: { [name]: name }, message: name });
  }

  return s;
}

describe("tokens", () => {
  it("checks scope, expiry, revocation, the repo it is for, and read-only repos", async () => {
    const { ns, host } = await setup();
    const { token: write, repo } = await createRepo(ns, host, "r", createOpts({}));
    const { token: other, repo: ro } = await createRepo(ns, host, "ro", createOpts({ readOnly: true }));
    const read = await ns.createToken("r", "read", 60);

    assert.deepEqual(await ns.checkToken(repo.id, write.plaintext), { read: true, write: true });
    assert.deepEqual(await ns.checkToken(repo.id, read.plaintext), { read: true, write: false });
    assert.deepEqual(await ns.checkToken(ro.id, other.plaintext), { read: true, write: false });
    assert.deepEqual(await ns.gitAccess("r", read.plaintext), { id: repo.id, access: { read: true, write: false } });
    assert.equal(await ns.checkToken(repo.id, other.plaintext), null);
    assert.equal(await ns.checkToken(repo.id, "art_v1_wrong"), null);

    assert.equal(await ns.revokeToken("r", read.id), true);
    assert.equal(await ns.revokeToken("r", read.id), false);
    assert.equal(await ns.revokeToken("r", write.plaintext), true);
    assert.equal(await ns.checkToken(repo.id, read.plaintext), null);
    assert.deepEqual((await ns.listTokens("r")).tokens.map((t) => t.state), ["revoked", "revoked"]);
    await assert.rejects(ns.createToken("nope", "read", 60), code("NOT_FOUND"));
  });
});
