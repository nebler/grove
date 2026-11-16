// Cloudflare Artifacts' rules: a Namespace on an in-memory SQLite, and the flows run against a
// fake host whose repos are real Repositories.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Repository } from "grove-store";
import { memorySql } from "grove-store/testing";
import { ArtifactsError } from "../src/errors.js";
import { type ForkOutcome, type RepoHost, applyForkPolicy, createRepo, deleteRepo, finishDeletes, forkRepo } from "../src/flows.js";
import { type ForkPolicy, checkName, checkTtl, createOpts, forkOpts, forkPolicy, listOpts } from "../src/input.js";
import { Namespace } from "../src/namespace.js";

/** Repos in memory. A fork copies; one of a repo already `maxDepth` forks deep is refused. */
class FakeHost implements RepoHost {
  readonly repos = new Map<string, Repository>();
  readonly depth = new Map<string, number>();
  failNext: "init" | "fork" | "destroy" | null = null;

  constructor(readonly maxDepth = 16) {}

  #fail(step: "init" | "fork" | "destroy") {
    if (this.failNext !== step) return;

    this.failNext = null;
    throw new Error(`${step} crashed`);
  }

  repo(name: string): Repository {
    const r = this.repos.get(name);

    assert.ok(r, `no repo ${name}`);

    return r;
  }

  async init(name: string, opts: { defaultBranch: string }) {
    this.#fail("init");

    const r = this.repos.get(name) ?? new Repository(memorySql());

    await r.init(opts);
    this.repos.set(name, r);
  }

  async fork(from: string, to: string, policy: ForkPolicy): Promise<ForkOutcome> {
    if (this.repos.has(to)) return "exists";

    if ((this.depth.get(from) ?? 0) >= this.maxDepth) return "too-deep";

    this.#fail("fork");
    // The policy travels as a host's fork input does (JSON), and the fork checks it on arrival.
    await this.copy(from, to, forkPolicy(JSON.parse(JSON.stringify(policy))));
    this.depth.set(to, (this.depth.get(from) ?? 0) + 1);

    return "forked";
  }

  async copy(from: string, to: string, policy: ForkPolicy) {
    const target = this.repos.get(to) ?? new Repository(memorySql());

    await target.migrate();
    this.repos.set(to, target);

    for (let c = await target.copyFrom(from); c !== null;) c = await target.importPage(await this.repo(from).exportPage(c));

    await applyForkPolicy(target, policy);
  }

  async destroy(name: string) {
    this.#fail("destroy");
    this.repos.delete(name);
  }
}

async function setup() {
  const ns = new Namespace(memorySql());

  await ns.migrate();

  return { ns, host: new FakeHost() };
}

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
    assert.deepEqual(forkOpts({ defaultBranchOnly: true }), { description: null, readOnly: false, defaultBranchOnly: true });
  });

  it("takes token lifetimes from a minute to a year", () => {
    assert.equal(checkTtl(undefined), 86_400);
    assert.equal(checkTtl(60), 60);

    for (const bad of [59, 31_536_001, 1.5, "60"]) assert.throws(() => checkTtl(bad), code("INVALID_TTL"));
  });
});

describe("create, get, list, delete", () => {
  it("creates a repo with a write token; a second create is ALREADY_EXISTS (10201)", async () => {
    const { ns, host } = await setup();
    const made = await createRepo(ns, host, "r", createOpts({ description: "d", setDefaultBranch: "trunk" }));

    assert.equal(made.repo.state, "ready");
    assert.equal(made.repo.default_branch, "trunk");
    assert.match(made.token.plaintext, /^art_v1_/);
    assert.deepEqual(await host.repo("r").settings(), { defaultBranch: "trunk", readOnly: false });
    await assert.rejects(createRepo(ns, host, "r", createOpts({})), { ...code("ALREADY_EXISTS"), numericCode: 10201 });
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
    const { token } = await createRepo(ns, host, "r", createOpts({}));

    await createRepo(ns, host, "s", createOpts({}));
    assert.equal(await deleteRepo(ns, host, "r"), true);
    assert.equal(await deleteRepo(ns, host, "r"), false);
    await assert.rejects(ns.get("r"), code("NOT_FOUND"));
    assert.equal(await ns.checkToken("r", token.plaintext), null);

    host.failNext = "destroy";
    await assert.rejects(deleteRepo(ns, host, "s"), /destroy crashed/);
    await assert.rejects(ns.get("s"), code("NOT_FOUND"));
    await finishDeletes(ns, host);
    assert.deepEqual(await ns.pending(), []);
    assert.equal(host.repos.has("s"), false);
  });
});

describe("fork", () => {
  async function withSource() {
    const s = await setup();

    await createRepo(s.ns, s.host, "src", createOpts({ description: "source" }));

    const src = s.host.repo("src");
    const { commit } = await src.commit({ changes: { a: "1" }, message: "1" });

    await src.updateRefs([{ name: "refs/heads/feature", expect: null, to: commit }]);

    return { ...s, commit };
  }

  it("forks with the source's refs; defaultBranchOnly and readOnly apply to the fork only", async () => {
    const { ns, host, commit } = await withSource();
    const f = await forkRepo(ns, host, "default", "src", "f", forkOpts({ defaultBranchOnly: true, readOnly: true }));

    assert.equal(f.mode, "fork");
    assert.equal(f.repo.source, "artifacts:default/src");
    assert.equal(f.repo.description, "source");
    assert.deepEqual(await host.repo("f").refs(), new Map([["refs/heads/main", commit]]));
    assert.equal((await host.repo("f").settings()).readOnly, true);
    assert.deepEqual([...(await host.repo("src").refs()).keys()], ["refs/heads/feature", "refs/heads/main"]);
    assert.deepEqual(await ns.checkToken("f", f.token.plaintext), { read: true, write: false });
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
    const { ns, host, commit } = await withSource();
    const modes: string[] = [];
    let from = "src";

    for (let i = 1; i <= 18; i++) {
      modes.push((await forkRepo(ns, host, "default", from, `c${i}`, forkOpts({}))).mode);
      from = `c${i}`;
    }

    assert.deepEqual(modes, [...Array.from({ length: 16 }, () => "fork"), "copy", "fork"]);
    assert.equal(await host.repo("c17").copiedFrom(), "c16");
    assert.equal(await host.repo("c18").resolve("main"), commit);
  });

  it("a fork interrupted mid-way is resumed by a retry; until then get says FORK_IN_PROGRESS", async () => {
    const { ns, host } = await withSource();

    host.failNext = "fork";
    await assert.rejects(forkRepo(ns, host, "default", "src", "f", forkOpts({})), /fork crashed/);
    await assert.rejects(ns.get("f"), code("FORK_IN_PROGRESS"));
    assert.equal((await forkRepo(ns, host, "default", "src", "f", forkOpts({}))).repo.state, "ready");
  });
});

describe("tokens", () => {
  it("checks scope, expiry, revocation, the repo it is for, and read-only repos", async () => {
    const { ns, host } = await setup();
    const { token: write } = await createRepo(ns, host, "r", createOpts({}));
    const { token: other } = await createRepo(ns, host, "ro", createOpts({ readOnly: true }));
    const read = await ns.createToken("r", "read", 60);

    assert.deepEqual(await ns.checkToken("r", write.plaintext), { read: true, write: true });
    assert.deepEqual(await ns.checkToken("r", read.plaintext), { read: true, write: false });
    assert.deepEqual(await ns.checkToken("ro", other.plaintext), { read: true, write: false });
    assert.equal(await ns.checkToken("r", other.plaintext), null);
    assert.equal(await ns.checkToken("r", "art_v1_wrong"), null);

    assert.equal(await ns.revokeToken("r", read.id), true);
    assert.equal(await ns.revokeToken("r", read.id), false);
    assert.equal(await ns.revokeToken("r", write.plaintext), true);
    assert.equal(await ns.checkToken("r", read.plaintext), null);
    assert.deepEqual((await ns.listTokens("r")).tokens.map((t) => t.state), ["revoked", "revoked"]);
    await assert.rejects(ns.createToken("nope", "read", 60), code("NOT_FOUND"));
  });
});
