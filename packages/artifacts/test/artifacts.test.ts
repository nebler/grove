import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Repository } from "grove-store";
import { memorySql } from "grove-store/testing";
import { ArtifactsError } from "../src/errors.js";
import { createRepo, deleteRepo, finishDeletes, forkRepo } from "../src/flows.js";
import { checkName, checkTtl, commitInput, createOpts, forkOpts, listOpts } from "../src/input.js";
import { Namespace } from "../src/namespace.js";
import { KEEP_ENDED_MS, TOKEN_GRANT_OF_REPO } from "../src/tokens.js";
import { FakeHost, code, repoOf, setup, withSource } from "./fake-host.js";

it("migrates existing and new token stores to an ordered repository lookup", async () => {
  const sql = memorySql();
  const ns = new Namespace(sql);

  const plan = () => sql.execute<{ detail: string }>(
    "EXPLAIN QUERY PLAN SELECT id, scope FROM tokens WHERE repo_id = ? ORDER BY created_at, id", "repo");

  await ns.migrate();
  assert.deepEqual((await plan()).map((row) => row.detail), ["SEARCH tokens USING INDEX tokens_repo_created (repo_id=?)"]);
  await sql.execute("DROP INDEX tokens_repo_created");
  assert.deepEqual((await plan()).map((row) => row.detail), ["SCAN tokens", "USE TEMP B-TREE FOR ORDER BY"]);
  await ns.migrate();
  assert.deepEqual((await plan()).map((row) => row.detail), ["SEARCH tokens USING INDEX tokens_repo_created (repo_id=?)"]);
});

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
    assert.deepEqual(forkOpts(undefined), { description: null, readOnly: false, defaultBranchOnly: true });
    assert.equal(forkOpts({ defaultBranchOnly: false }).defaultBranchOnly, false);
  });

  it("refuses non-branch refs in create and commit input", () => {
    for (const branch of ["refs/tags/v1", "refs/notes/commits"]) {
      assert.throws(() => createOpts({ setDefaultBranch: branch }), code("INVALID_INPUT"));
      assert.throws(() => commitInput({ branch, changes: {}, message: "m" }), code("INVALID_INPUT"));
    }

    assert.equal(createOpts({ setDefaultBranch: "refs/heads/main" }).defaultBranch, "refs/heads/main");
    assert.equal(commitInput({ branch: "topic/one", changes: {}, message: "m" }).branch, "topic/one");
  });

  it("takes integers only as safe ones: a limit past 2^53, NaN or Infinity is INVALID_INPUT", () => {
    for (const n of [2 ** 60, 1e300, Number.NaN, Infinity, -Infinity, 1.5]) assert.throws(() => listOpts({ limit: n }), code("INVALID_INPUT"), String(n));
  });

  it("a file named __proto__ is a path like any other: written as text or bytes, and deleted, in an object or as pairs; prototype names aren't options", async () => {
    const repo = new Repository(memorySql());
    const as = (json: string) => commitInput(JSON.parse(json));

    await repo.init({ defaultBranch: "main" });
    await repo.commit(as('{"changes":{"__proto__":"hello","constructor":"c"},"message":"m"}'));
    assert.equal(Buffer.from((await repo.read("main", "__proto__")) ?? "").toString(), "hello");
    await repo.commit(commitInput({ changes: Object.fromEntries([["__proto__", new Uint8Array([1, 2])]]), message: "bytes" }));
    assert.deepEqual([...((await repo.read("main", "__proto__")) ?? [])], [1, 2]);
    await repo.commit(as('{"changes":{"__proto__":null},"message":"gone"}'));
    assert.equal(await repo.read("main", "__proto__"), null);
    assert.equal(Buffer.from((await repo.read("main", "constructor")) ?? "").toString(), "c");
    await repo.commit(as('{"changes":[["__proto__","again"]],"message":"pairs"}'));
    assert.equal(Buffer.from((await repo.read("main", "__proto__")) ?? "").toString(), "again");
    assert.throws(() => commitInput({ changes: [["a"]], message: "m" }), code("INVALID_INPUT"));

    for (const json of ['{"__proto__":true}', '{"constructor":true}', '{"toString":"x"}']) assert.throws(() => createOpts(JSON.parse(json)), code("INVALID_INPUT"), json);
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
    await assert.rejects(ns.gitRoute("r", r.token.plaintext), code("NOT_FOUND"));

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
  it("keeps a legacy HEAD in forks and clones while file writes require a branch", async () => {
    const { ns, host } = await setup();
    const defaultBranch = "refs/tags/v1";
    const source = await ns.begin("src", "create", { description: null, defaultBranch, readOnly: false, fork: null });
    const sql = memorySql();
    const repo = new Repository(sql);

    await repo.init({ defaultBranch: "main" });
    const { commit } = await repo.commit({ expect: "any", changes: { a: "one" }, message: "initial" });

    await repo.updateRefs([{ name: defaultBranch, expect: null, to: commit }]);
    await sql.execute("UPDATE meta SET v = ? WHERE k = 'defaultBranch'", defaultBranch);
    host.repos.set(source.id, repo);
    await ns.finish(source);

    for (const mode of ["fork", "clone"]) {
      if (mode === "clone") host.depth.set(source.id, host.maxDepth);

      const child = await forkRepo(ns, host, "ns", "src", mode, forkOpts({}));
      const copy = host.repo(child.repo.id);

      assert.equal(child.mode, mode);
      assert.equal(child.repo.default_branch, defaultBranch);
      assert.equal(await copy.resolve("HEAD"), commit);
      await assert.rejects(copy.commit({ expect: "any", changes: {}, message: "implicit" }), /specify a branch/);
      const written = await copy.commit({ expect: "any", branch: "topic", changes: { b: "two" }, message: "explicit" });

      assert.equal(await copy.resolve("topic"), written.commit);
      assert.equal(await copy.resolve("HEAD"), commit);
    }
  });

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
    assert.deepEqual(await s.ns.gitRoute("f", f.token.plaintext), { id: f.repo.id, access: { read: true, write: false } });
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

  it("a fork the host refuses as too deep is a clone, and a chain goes on from it", async () => {
    const s = await withSource();
    const modes: string[] = [];
    let from = "src";

    for (let i = 1; i <= 18; i++) {
      modes.push((await forkRepo(s.ns, s.host, "default", from, `c${i}`, forkOpts({}))).mode);
      from = `c${i}`;
    }

    assert.deepEqual(modes, [...Array.from({ length: 16 }, () => "fork"), "clone", "fork"]);
    assert.equal(await (await repoOf(s, "c18")).resolve("main"), s.commit);
  });
});

describe("tokens", () => {
  it("checks scope, expiry, revocation, the repo it is for, and read-only repos", async () => {
    const { ns, host } = await setup();
    const { token: write, repo } = await createRepo(ns, host, "r", createOpts({}));
    const { token: other, repo: ro } = await createRepo(ns, host, "ro", createOpts({ readOnly: true }));
    const read = await ns.createToken("r", "read", 60);

    assert.deepEqual(await ns.gitRoute("r", write.plaintext), { id: repo.id, access: { read: true, write: true } });
    assert.deepEqual(await ns.gitRoute("r", read.plaintext), { id: repo.id, access: { read: true, write: false } });
    assert.deepEqual(await ns.gitRoute("ro", other.plaintext), { id: ro.id, access: { read: true, write: false } });
    assert.deepEqual(await ns.gitRoute("r", other.plaintext), { id: repo.id, access: null });
    assert.deepEqual(await ns.gitRoute("r", "art_v1_wrong"), { id: repo.id, access: null });

    assert.equal(await ns.revokeToken("r", read.id), true);
    assert.equal(await ns.revokeToken("r", read.id), false);
    assert.equal(await ns.revokeToken("r", write.plaintext), true);
    assert.deepEqual(await ns.gitRoute("r", read.plaintext), { id: repo.id, access: null });
    assert.deepEqual((await ns.listTokens("r")).tokens.map((t) => t.state), ["revoked", "revoked"]);
    await assert.rejects(ns.createToken("nope", "read", 60), code("NOT_FOUND"));
  });

  it("a git request is routed to the repository's id with what its token may do: nothing for no token, another repository's or a revoked one, and NOT_FOUND for no repository", async () => {
    const { ns, host } = await setup();
    const { token: write, repo } = await createRepo(ns, host, "r", createOpts({}));
    const { token: other, repo: ro } = await createRepo(ns, host, "ro", createOpts({ readOnly: true }));
    const read = await ns.createToken("r", "read", 60);

    assert.deepEqual(await ns.gitRoute("r", write.plaintext), { id: repo.id, access: { read: true, write: true } });
    assert.deepEqual(await ns.gitRoute("r", read.plaintext), { id: repo.id, access: { read: true, write: false } });
    assert.deepEqual(await ns.gitRoute("ro", other.plaintext), { id: ro.id, access: { read: true, write: false } });
    assert.deepEqual(await ns.gitRoute("r", other.plaintext), { id: repo.id, access: null });
    assert.deepEqual(await ns.gitRoute("r", null), { id: repo.id, access: null });
    await assert.rejects(ns.gitRoute("nope", write.plaintext), code("NOT_FOUND"));

    assert.equal(await ns.revokeToken("r", write.plaintext), true);
    assert.deepEqual(await ns.gitRoute("r", write.plaintext), { id: repo.id, access: null });

    await deleteRepo(ns, host, "r");
    await assert.rejects(ns.gitRoute("r", read.plaintext), code("NOT_FOUND"));
  });

  it("a token gives its access until the second it expires and nothing after", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const { ns, host } = await setup();
    const { repo } = await createRepo(ns, host, "r", createOpts({}));
    const short = await ns.createToken("r", "write", 60);

    t.mock.timers.tick(60_000);
    assert.deepEqual(await ns.gitRoute("r", short.plaintext), { id: repo.id, access: { read: true, write: true } });
    t.mock.timers.tick(1);
    assert.deepEqual(await ns.gitRoute("r", short.plaintext), { id: repo.id, access: null });
  });

  it("a git request's route and its token's access are read in one statement", async () => {
    const sql = memorySql();
    const statements: string[] = [];

    const ns = new Namespace({
      execute: (text, ...params) => {
        statements.push(text);

        return sql.execute(text, ...params);
      },
      transaction: (fn) => sql.transaction(fn),
    });

    await ns.migrate();

    const { token, repo } = await createRepo(ns, new FakeHost(), "r", createOpts({}));

    statements.length = 0;
    assert.deepEqual(await ns.gitRoute("r", token.plaintext), { id: repo.id, access: { read: true, write: true } });
    assert.deepEqual(statements, [TOKEN_GRANT_OF_REPO]);
  });

  it("deletes a repo's tokens that ended over 30 days ago when it issues one", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

    const { ns, host } = await setup();

    await createRepo(ns, host, "r", createOpts({}));

    const short = await ns.createToken("r", "read", 60);
    const revoked = await ns.createToken("r", "read", 31_536_000);

    await ns.revokeToken("r", revoked.id);
    t.mock.timers.tick(KEEP_ENDED_MS);
    await ns.createToken("r", "read", 60);
    assert.equal((await ns.listTokens("r")).total, 4, "ended, but not 30 days ago: still listed");
    t.mock.timers.tick(60_000 + 1);

    const last = await ns.createToken("r", "write", 31_536_000);
    const ids = (await ns.listTokens("r")).tokens.map((x) => x.id);

    assert.ok(!ids.includes(short.id) && !ids.includes(revoked.id) && ids.includes(last.id), JSON.stringify(ids));
  });
});
