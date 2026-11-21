// The releases of apps on a host whose repositories are real Repositories on in-memory SQLite. A
// fork copies the database, as Rivet's actor fork does.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { ConflictError, InputError, LimitError, type Limits, NotFoundError, Repository, type Sql } from "grove-store";
import { forkSql, memorySql } from "grove-store/testing";
import { type Artifact, type Host, LocalWatch, type PublishInput, type ReleaseRepository, Releases, releaseRepository } from "../src/index.js";

const LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
const SERVE = { maxRequestBytes: 1 << 20, maxResponseBytes: 8 << 20 };

/** Repositories by app id. Each is handed out through a plain object of the calls a ReleaseRepository has, as an actor's handle would be. */
class FakeHost implements Host {
  readonly repos = new Map<string, { sql: Sql; repo: Repository; ready: Promise<void> }>();
  /** The next activation (ref move) fails, as a crash between storing and activating would. */
  failNextMove = false;
  /** Set, the next commit on `releases` waits for it after storing: a publish paused between storing and activating. */
  pauseAfterStore: Promise<void> | null = null;
  limits = LIMITS;

  get maxArtifactBytes() {
    return this.limits.maxFileBytes;
  }

  async open(appId: string, create: boolean): Promise<ReleaseRepository | null> {
    let r = this.repos.get(appId);

    if (!r && create) {
      const sql = memorySql();
      const repo = new Repository(sql, { limits: this.limits });

      // In the map before its init is awaited: two first opens at once get one repository.
      r = { sql, repo, ready: repo.init({ defaultBranch: "main" }) };
      this.repos.set(appId, r);
    }

    if (!r) return null;

    await r.ready;

    return this.#handle(r.repo);
  }

  async fork(from: string, to: string): Promise<void> {
    const r = this.repos.get(from);

    assert.ok(r);

    if (this.repos.has(to)) throw new ConflictError(`app ${to}`, null, to);

    const sql = await forkSql(r.sql);

    this.repos.set(to, { sql, repo: new Repository(sql, { limits: this.limits }), ready: Promise.resolve() });
  }

  repo(appId: string): Repository {
    const r = this.repos.get(appId);

    assert.ok(r, `no repo ${appId}`);

    return r.repo;
  }

  #handle(r: Repository): ReleaseRepository {
    return {
      ...releaseRepository(r),
      commit: async (c) => {
        const result = await r.commit(c);
        const pause = this.pauseAfterStore;

        if (pause !== null && c.branch === "refs/heads/releases") {
          this.pauseAfterStore = null;
          await pause;
        }

        return result;
      },
      updateRefs: async (moves) => {
        if (this.failNextMove) {
          this.failNextMove = false;
          throw new Error("crashed before activating");
        }

        return r.updateRefs(moves);
      },
    };
  }
}

function artifact(code: string): Artifact {
  const bytes = new TextEncoder().encode(code);

  return { format: "dynamic-apps-direct-v2", entrypoint: "direct-v2/main.mjs", hash: createHash("sha256").update(bytes).digest("hex"), bytes, byteLength: bytes.length, usesRivetKit: false };
}

const input = (appId: string, code: string, createdAt = 1): PublishInput => ({ appId, buildId: `build-${code}`, artifact: artifact(code), createdAt });

function setup() {
  const host = new FakeHost();
  const watch = new LocalWatch();

  return { host, watch, releases: new Releases(host, watch, SERVE) };
}

const text = (b: Uint8Array | undefined) => (b === undefined ? undefined : Buffer.from(b).toString("utf8"));

it("walks release history and nested files with one read of each body", async () => {
  const sql = memorySql();
  let objects = 0;

  const repo = new Repository({
    execute: (query, ...params) => {
      if (query.includes("FROM objects")) objects++;

      return sql.execute(query, ...params);
    },
    transaction: (fn) => sql.transaction(fn),
  });

  await repo.init({ defaultBranch: "main" });
  const first = await repo.commit({ changes: { "a/b/c/file": "text" }, message: "first" });

  for (let i = 0; i < 5; i++) await repo.commit({ changes: {}, message: String(i) });

  const releases = releaseRepository(repo);

  objects = 0;
  assert.equal(await releases.inHistory("main", first.commit), true);
  const historyReads = objects;

  objects = 0;
  assert.deepEqual(await releases.files(first.commit), ["a/b/c/file"]);
  assert.deepEqual([historyReads, objects], [6, 6]);
});

describe("releases", () => {
  it("publish then load gives back the same bytes and fields, with the host's serve limits", async () => {
    const { releases } = setup();
    const a = input("app", "export default 1;", 1700);
    const { release } = await releases.publishRelease(a);
    const loaded = await releases.loadActiveRelease("app");

    assert.ok(loaded);

    // The store hands back a Buffer, a Uint8Array whose deepEqual differs from the one sent.
    assert.deepEqual({ ...loaded, artifact: { ...loaded.artifact, bytes: new Uint8Array(loaded.artifact.bytes) } }, { appId: "app", release, artifact: a.artifact, ...SERVE });
    assert.equal(await releases.loadActiveRelease("other"), undefined);
  });

  it("a second publish becomes active and the first stays in history; a rollback serves the first again; the watcher hears each move in order", async () => {
    const { releases } = setup();
    const seen: string[] = [];
    const unsubscribe = await releases.watchActiveRelease("app", () => seen.push("moved"));
    const first = await releases.publishRelease(input("app", "v1"));

    seen.push(`after ${first.release}`);

    const second = await releases.publishRelease(input("app", "v2"));

    seen.push(`after ${second.release}`);
    assert.equal(text((await releases.loadActiveRelease("app"))?.artifact.bytes), "v2");

    const history = await releases.history("app");

    assert.deepEqual(history.map((r) => [r.release, r.buildId, r.active]), [[second.release, "build-v2", true], [first.release, "build-v1", false]]);

    await releases.rollback("app", first.release, second.release);
    seen.push("after rollback");
    assert.equal(text((await releases.loadActiveRelease("app"))?.artifact.bytes), "v1");
    assert.deepEqual(seen, ["moved", `after ${first.release}`, "moved", `after ${second.release}`, "moved", "after rollback"]);

    // A rollback that expected the release no longer active is refused; one to a commit not in history too.
    await assert.rejects(releases.rollback("app", second.release, second.release), ConflictError);
    await assert.rejects(releases.rollback("app", "0".repeat(40)), /no release 0{40} in the newest 10000 \(older ones aren't searched\)/);

    unsubscribe();
    await releases.rollback("app", second.release);
    assert.equal(seen.length, 6);
  });

  it("a publish that fails between storing and activating leaves the old release active; its retry activates it without storing twice", async () => {
    const { host, releases } = setup();
    const first = await releases.publishRelease(input("app", "v1"));

    host.failNextMove = true;
    await assert.rejects(releases.publishRelease(input("app", "v2")), /crashed/);
    assert.equal((await releases.loadActiveRelease("app"))?.release, first.release);

    const stored = await host.repo("app").metrics();
    const retry = await releases.publishRelease(input("app", "v2"));

    assert.deepEqual(await host.repo("app").metrics(), stored);
    assert.equal((await releases.loadActiveRelease("app"))?.release, retry.release);
    assert.deepEqual((await releases.history("app")).map((r) => r.release), [retry.release, first.release]);
  });

  it("a publish paused between storing and activating while another publish lands: one succeeds, the other is told", async () => {
    const { host, releases } = setup();

    await releases.publishRelease(input("app", "v0"));

    let resume = () => {};

    host.pauseAfterStore = new Promise((r) => (resume = r));

    const slow = releases.publishRelease(input("app", "slow"));

    while (host.pauseAfterStore !== null) await new Promise((r) => setImmediate(r));

    const fast = await releases.publishRelease(input("app", "fast"));

    resume();
    await assert.rejects(slow, ConflictError);
    assert.equal((await releases.loadActiveRelease("app"))?.release, fast.release);
    assert.deepEqual((await releases.history("app")).map((r) => [r.buildId, r.active]), [["build-fast", true], ["build-slow", false], ["build-v0", false]]);
  });

  it("a publish paused between storing and activating while a rollback lands: the publish is told, the rollback stands", async () => {
    const { host, releases } = setup();
    const v1 = await releases.publishRelease(input("app", "v1"));
    const v2 = await releases.publishRelease(input("app", "v2"));
    let resume = () => {};

    host.pauseAfterStore = new Promise((r) => (resume = r));

    const slow = releases.publishRelease(input("app", "v3"));

    while (host.pauseAfterStore !== null) await new Promise((r) => setImmediate(r));

    await releases.rollback("app", v1.release, v2.release);
    resume();
    await assert.rejects(slow, ConflictError);
    assert.equal((await releases.loadActiveRelease("app"))?.release, v1.release);
  });

  it("a rollback to a commit of `source`, though its files are named release.json and artifact: refused", async () => {
    const { releases } = setup();
    const v1 = await releases.publishRelease(input("app", "v1"));
    const fake = input("app", "fake");
    const meta = { buildId: "build-fake", hash: fake.artifact.hash, format: fake.artifact.format, entrypoint: fake.artifact.entrypoint, usesRivetKit: false, byteLength: fake.artifact.byteLength, createdAt: 1, source: null };
    const source = await releases.saveSource("app", { "release.json": JSON.stringify(meta), artifact: "fake" });

    await assert.rejects(releases.rollback("app", source), NotFoundError);
    await assert.rejects(releases.changes("app", v1.release, source), NotFoundError);
    assert.equal((await releases.loadActiveRelease("app"))?.release, v1.release);
  });

  it("a save where a file becomes a directory, and one where a directory becomes a file", async () => {
    const { host, releases } = setup();

    await releases.saveSource("app", { a: "old", "b/c.ts": "1", "b/d/e.ts": "2" });

    const s2 = await releases.saveSource("app", { "a/b.ts": "new", b: "file" });

    assert.equal(text((await host.repo("app").read(s2, "a/b.ts")) ?? undefined), "new");
    assert.equal(text((await host.repo("app").read(s2, "b")) ?? undefined), "file");

    const s3 = await releases.saveSource("app", { a: "file again", "b/c.ts": "dir again" });

    assert.equal(text((await host.repo("app").read(s3, "a")) ?? undefined), "file again");
    assert.equal(text((await host.repo("app").read(s3, "b/c.ts")) ?? undefined), "dir again");
    assert.deepEqual((await host.repo("app").list(s3, "")).map((e) => e.name), ["a", "b"]);
    assert.deepEqual((await host.repo("app").list(s3, "b")).map((e) => e.name), ["c.ts"]);

    // Names that sort between a file and what is written under it don't hide that it became a directory.
    const s4 = await releases.saveSource("app", { "a-b": "1", "a.b": "2", "a/c": "3" });

    // In git's tree order, where a directory sorts as its name with a slash.
    assert.deepEqual((await host.repo("app").list(s4, "")).map((e) => e.name), ["a-b", "a.b", "a"]);
    assert.equal(text((await host.repo("app").read(s4, "a/c")) ?? undefined), "3");
  });

  it("a source with a path over 4,096 bytes or over 2,000 files is refused at once, its app not even created", async () => {
    const { host, releases } = setup();
    const started = performance.now();

    // 200 KB of name; listing its directories would be ten billion characters.
    await assert.rejects(releases.saveSource("app", { [`${"a/".repeat(100_000)}b`]: "x" }), InputError);
    await assert.rejects(releases.saveSource("app", { [`${"é".repeat(2049)}`]: "x" }), InputError);
    await assert.rejects(releases.saveSource("app", Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`f${i}`, ""]))), LimitError);
    assert.ok(performance.now() - started < 1000, `${performance.now() - started} ms`);
    assert.equal(host.repos.has("app"), false);
  });

  it("an artifact over the limit and a bad app id are refused with nothing stored, a first publish's app not even created", async () => {
    const { host, releases } = setup();

    host.limits = { ...LIMITS, maxFileBytes: 1024 };
    await assert.rejects(releases.publishRelease(input("app", "x".repeat(1025))), LimitError);
    assert.equal(host.repos.has("app"), false);
    await releases.saveSource("app", { "a.ts": "1" });

    const stored = await host.repo("app").metrics();

    await assert.rejects(releases.publishRelease(input("app", "x".repeat(1025))), LimitError);
    assert.deepEqual(await host.repo("app").metrics(), stored);
    assert.equal(await releases.loadActiveRelease("app"), undefined);

    // Each an artifact Dynamic Apps' loader would refuse.
    const good = input("app", "v1");

    const refused = [
      { ...good.artifact, byteLength: 1 },
      { ...good.artifact, hash: good.artifact.hash.toUpperCase() },
      { ...good.artifact, bytes: new Uint8Array(), byteLength: 0, hash: createHash("sha256").digest("hex") },
      { ...good.artifact, usesRivetKit: true },
    ];

    for (const artifact of refused) await assert.rejects(releases.publishRelease({ ...good, artifact }), InputError);

    assert.deepEqual(await host.repo("app").metrics(), stored);

    // Dynamic Apps' rule: lowercase letters, digits and -, a letter or digit first, at most 63.
    for (const id of ["", "../x", "-x", "App", "a.b", "a_b", "a/b", "a b", "a".repeat(64), "ü"]) {
      await assert.rejects(releases.publishRelease(input(id, "v1")), InputError, id);
      await assert.rejects(releases.saveSource(id, { "a.ts": "1" }), InputError, id);
      assert.equal(host.repos.has(id), false);
    }
  });

  it("history names each release's source, and what changed between two releases is the diff of their sources", async () => {
    const { releases } = setup();
    // JSON.parse makes `__proto__` an own key, as a file name from the network would be.
    const s1 = await releases.saveSource("app", { "src/main.ts": "1", "src/old.ts": "x", "README.md": "hi", ...JSON.parse('{"__proto__":"p"}') });
    const r1 = await releases.publishRelease(input("app", "v1"));
    const s2 = await releases.saveSource("app", { "src/main.ts": "2", "src/new.ts": "y", "README.md": "hi" });
    const r2 = await releases.publishRelease(input("app", "v2"));

    assert.deepEqual((await releases.history("app")).map((r) => r.source), [s2, s1]);
    assert.deepEqual(await releases.changes("app", r1.release, r2.release), [
      { path: "__proto__", status: "deleted" },
      { path: "src/main.ts", status: "modified" },
      { path: "src/new.ts", status: "added" },
      { path: "src/old.ts", status: "deleted" },
    ]);
    assert.deepEqual(await releases.history("app", { limit: 1, offset: 1 }).then((h) => h.map((r) => r.release)), [r1.release]);
  });

  it("a publish told its source records that one, though another deploy saved its own meanwhile", async () => {
    const { host, releases } = setup();
    const a = await releases.saveSource("app", { "main.ts": "a" });
    const b = await releases.saveSource("app", { "main.ts": "b" });
    const ra = await releases.publishRelease(input("app", "a"), { source: a });
    const rb = await releases.publishRelease(input("app", "b"), { source: b });

    assert.deepEqual((await releases.history("app")).map((r) => [r.release, r.source]), [[rb.release, b], [ra.release, a]]);
    assert.deepEqual(await releases.changes("app", ra.release, rb.release), [{ path: "main.ts", status: "modified" }]);

    // Told a commit that isn't on `source` (here a release's), the publish stores nothing; a first publish creates no app.
    await assert.rejects(releases.publishRelease(input("app", "c"), { source: ra.release }), NotFoundError);
    assert.equal((await releases.history("app")).length, 2);
    await assert.rejects(releases.publishRelease(input("new", "c"), { source: a }), NotFoundError);
    assert.equal(host.repos.has("new"), false);
  });

  it("a remix loads the same artifact under the new id, then diverges", async () => {
    const { host, releases } = setup();
    const { release } = await releases.publishRelease(input("app", "v1"));

    await releases.remix("app", "fork");

    const loaded = await releases.loadActiveRelease("fork");

    assert.equal(loaded?.appId, "fork");
    assert.equal(loaded?.release, release);
    assert.equal(text(loaded?.artifact.bytes), "v1");

    await releases.publishRelease(input("fork", "v2"));
    assert.equal(text((await releases.loadActiveRelease("fork"))?.artifact.bytes), "v2");
    assert.equal(text((await releases.loadActiveRelease("app"))?.artifact.bytes), "v1");
    assert.equal((await releases.history("app")).length, 1);
    assert.equal((await releases.history("fork")).length, 2);

    // Onto an app that exists, or from one that doesn't: refused.
    await assert.rejects(releases.remix("app", "fork"), /exists/);
    await assert.rejects(releases.remix("none", "other"), NotFoundError);

    // From an app with a source and no release: refused, nothing made.
    await releases.saveSource("unpublished", { "a.ts": "1" });
    await assert.rejects(releases.remix("unpublished", "copy"), /no release to remix/);
    assert.equal(host.repos.has("copy"), false);
  });

  it("gc after several publishes and a rollback collects nothing history names", async () => {
    const { host, releases } = setup();

    for (const v of ["v1", "v2", "v3"]) {
      await releases.saveSource("app", { "main.ts": v });
      await releases.publishRelease(input("app", v));
    }

    const history = await releases.history("app");
    const oldest = history.at(-1)?.release ?? "";

    await releases.rollback("app", oldest);

    const gc = await host.repo("app").gc();

    assert.ok("deleted" in gc && gc.deleted === 0, JSON.stringify(gc));

    for (const r of await releases.history("app")) {
      assert.equal(text((await host.repo("app").read(r.release, "artifact")) ?? undefined), r.buildId.replace("build-", ""));
      assert.ok(r.source && (await host.repo("app").readCommit(r.source)));
    }

    assert.equal(text((await releases.loadActiveRelease("app"))?.artifact.bytes), "v1");
  });
});
