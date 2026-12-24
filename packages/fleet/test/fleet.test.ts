import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { deflateSync } from "node:zlib";
import type { Repository } from "grove-store";
import { ZERO, Git, hashObject, memorySql, push, readsAsGitDoes, fetchInto, text } from "grove-store/testing";
import type { MemoryOptions } from "../../store/test/sqlite.js";
import { killable } from "../../store/test/batch-failures.js";
import { STATEMENTS } from "../../store/src/statements.js";
import { Fleet, scopedSql } from "../src/index.js";
import { runningSeveral } from "./several.js";

setFlagsFromString("--expose-gc");

// SAFETY: the flag above makes V8 define gc in a new context.
const collect = runInNewContext("gc") as () => void;

const SECRET = "export const key = 'only-in-a';\n";
const TEMPLATE = { "package.json": "{}\n", "src/button.tsx": "export const Button = () => null;\n" };
const TABLES = ["pool", "held", "refs", "meta", "quarantine", "parents", "special", "packs", "pack_chunks", "located", "thinned", "whole_bases", "repos"];
const SAME_TIME = { author: { name: "a", email: "a@b.c", at: 1_700_000_000, tz: "+0000" } };

async function fleet(opts: MemoryOptions = {}) {
  const sql = memorySql(opts);
  const made = new Fleet(runningSeveral(sql));

  await made.migrate();

  return { sql, fleet: made };
}

const rows = async (sql: ReturnType<typeof memorySql>, table: string) => Number((await sql.execute(`SELECT count(*) AS n FROM ${table}`))[0]?.n);

const seen = async (repo: Repository, oid: string, tip: string) => ({
  type: await repo.typeOf(oid),
  have: (await repo.have([oid])).length,
  fetched: await fetchInto(repo, [oid]).then(() => "sent", () => "refused"),
  branch: await repo.createBranch(`steal-${oid.slice(0, 6)}`, oid).then(() => "made", () => "refused"),
  tip: await repo.resolve("main") === tip,
});

describe("one repository of a fleet cannot reach another's objects", () => {
  it("by id, by a fetch, by a branch, or by a push that names them without sending them", async () => {
    const { fleet: f } = await fleet();
    const [a, b] = [await f.create("a"), await f.create("b")];
    const mine = await a.commit({ expect: null, message: "a", changes: { ...TEMPLATE, "secret.ts": SECRET } });
    const other = await b.commit({ expect: null, message: "b", changes: TEMPLATE });
    const secret = (await a.stat("main", "secret.ts"))?.oid ?? "";

    for (const oid of [secret, mine.commit]) assert.deepEqual(await seen(b, oid, other.commit), { type: null, have: 0, fetched: "refused", branch: "refused", tip: true }, oid);

    const git = new Git();

    git.write("secret.ts", SECRET);
    git.commit("claims the secret");

    const [commit, tree] = [git.run("rev-parse", "HEAD"), git.run("rev-parse", "HEAD^{tree}")];
    const withoutBlob = git.bytes(Buffer.from(`${commit}\n${tree}\n`), "pack-objects", "--stdout", "-q");
    const stolen = await b.receive(withoutBlob, [{ name: "refs/heads/stolen", expect: null, to: commit }]);

    assert.equal(stolen.results[0]?.ok, false);
    assert.equal(await b.typeOf(secret), null);

    const whole = await push(git, b, ["owned=HEAD"]);

    assert.equal(whole.results[0]?.ok, true);
    assert.equal(text(await b.read("owned", "secret.ts")), SECRET);
  });
});

describe("a fleet stores what its repositories share once", () => {
  it("keeps one copy of a template, and drops an object with its last holder", async () => {
    const { sql, fleet: f } = await fleet();
    const [a, b] = [await f.create("a"), await f.create("b")];

    await a.commit({ expect: null, message: "same", changes: TEMPLATE, ...SAME_TIME });

    const one = await rows(sql, "fleet_pool");

    await b.commit({ expect: null, message: "other message", changes: TEMPLATE, ...SAME_TIME });
    assert.deepEqual({ one, two: await rows(sql, "fleet_pool") }, { one: 5, two: 6 });

    const button = (await a.stat("main", "src/button.tsx"))?.oid ?? "";

    assert.deepEqual(await f.everHeld(button), ["a", "b"]);
    await f.remove("a");
    assert.deepEqual(await f.everHeld(button), ["b"]);
    assert.equal(text(await b.read("main", "src/button.tsx")), TEMPLATE["src/button.tsx"]);
    await f.remove("b");

    for (const table of TABLES) assert.equal(await rows(sql, `fleet_${table}`), 0, table);
  });

  it("shares what two repositories pushed, once gc unpacked their packs, and both still read as git has it", async () => {
    const { sql, fleet: f } = await fleet();
    const git = new Git();

    for (let v = 0; v < 4; v++) {
      git.write("f.txt", `${Array.from({ length: 400 }, (_, i) => `line ${i === v ? "edited" : i}`).join("\n")}\n`);
      git.commit(`v${v}`);
    }

    const [a, b] = [await f.create("a"), await f.create("b")];

    for (const repo of [a, b]) {
      assert.equal((await push(git, repo, ["main"])).results[0]?.ok, true);
      await repo.gc();
    }

    assert.deepEqual({ packs: await rows(sql, "fleet_packs"), stored: await rows(sql, "fleet_pool"), held: await rows(sql, "fleet_held") }, { packs: 0, stored: 12, held: 24 });

    for (const repo of [a, b]) await readsAsGitDoes(repo, git, "f.txt", 4);
  });

  it("shares a pack that takes several steps to unpack, killed at each transaction and run again, and every version reads as git has it all along", async () => {
    const git = new Git();

    git.write("many/0.txt", "0\n");

    for (let i = 1; i < 540; i++) writeFileSync(join(git.dir, `many/${i}.txt`), `${i}\n`);

    for (let v = 0; v < 20; v++) {
      git.write("f.txt", `${Array.from({ length: 40 }, (_, i) => `line ${i} of f.txt${i === v ? " edited" : ""}`).join("\n")}\n`);
      git.commit(`v${v}`);
    }

    for (let kill = 1, died = true; died; kill++) {
      const { sql, arm } = killable();
      const f = new Fleet(sql);

      await f.migrate();
      await push(git, await f.create("a"), ["main"]);
      arm(kill);
      died = await (await f.repository("a")).gc().then(() => false, () => true);
      arm(0);

      const again = new Fleet(sql);
      const a = await again.repository("a");

      await readsAsGitDoes(a, git, "f.txt", 20);
      assert.ok("deleted" in await a.gc());

      const objects = Number(git.run("rev-list", "--objects", "--all", "--count"));

      assert.deepEqual({ packs: await rows(sql, "fleet_packs"), entries: await rows(sql, "fleet_located"), held: await rows(sql, "fleet_held") }, { packs: 0, entries: 0, held: objects }, `killed at ${kill}`);
      assert.ok(died || kill > 4, `${kill} transactions`);
    }
  });

  it("collects one repository's garbage without touching a neighbour that holds the same objects", async () => {
    const { fleet: f } = await fleet();
    const [a, b] = [await f.create("a"), await f.create("b")];
    const [first] = await Promise.all([a, b].map((r) => r.commit({ expect: null, message: "same", changes: TEMPLATE, ...SAME_TIME })));

    await a.deleteBranch("main", first?.commit ?? ZERO);
    assert.ok("deleted" in await a.gc());
    assert.equal(await a.typeOf(first?.commit ?? ZERO), null);
    assert.equal(text(await b.read("main", "package.json")), "{}\n");
  });
});

describe("a fork", () => {
  it("reads and grows as its source did, stores no object again, and neither sees what the other writes next", async () => {
    const { sql, fleet: f } = await fleet();
    const a = await f.create("a");
    const { commit: start } = await a.commit({ expect: null, message: "start", changes: TEMPLATE });
    const stored = await rows(sql, "fleet_pool");
    const b = await f.fork("a", "b");

    assert.equal(await rows(sql, "fleet_pool"), stored);

    const { commit: inA } = await a.commit({ expect: start, message: "a", changes: { "a.ts": SECRET } });
    const { commit: inB } = await b.commit({ expect: start, message: "b", changes: { "b.ts": "b\n" } });

    assert.deepEqual({ a: await a.filePaths("main"), b: await b.filePaths("main") }, { a: ["a.ts", "package.json", "src/button.tsx"], b: ["b.ts", "package.json", "src/button.tsx"] });
    assert.deepEqual({ a: await a.typeOf(inB), b: await b.typeOf(inA) }, { a: null, b: null });

    await f.remove("a");

    const git = new Git();

    git.bytes((await fetchInto(b, [inB])).pack, "index-pack", "--stdin", "--strict");
    assert.equal(git.run("ls-tree", "-r", "--name-only", inB), "b.ts\npackage.json\nsrc/button.tsx");
  });

  it("of a repository whose pack is too large to unpack carries the pack", async () => {
    const { sql, fleet: f } = await fleet();
    const git = new Git();

    git.write("d/0.txt", "0\n");

    for (let i = 1; i < 2_001; i++) writeFileSync(join(git.dir, `d/${i}.txt`), `${i}\n`);
    git.run("add", "-A");
    git.commit("many");

    const a = await f.create("a");

    await push(git, a, ["main"]);

    const b = await f.fork("a", "b");

    assert.equal(await rows(sql, "fleet_packs"), 2);
    await f.remove("a");
    assert.deepEqual({ packs: await rows(sql, "fleet_packs"), last: text(await b.read("main", "d/2000.txt")) }, { packs: 1, last: "2000\n" });
  });

  it("of a read-only template can be written, and the template cannot", async () => {
    const { fleet: f } = await fleet();
    const a = await f.create("a");
    const { commit: start } = await a.commit({ expect: null, message: "start", changes: TEMPLATE });

    await a.seal({ readOnly: true, defaultBranchOnly: false });

    const b = await f.fork("a", "b");

    const { commit } = await b.commit({ expect: start, message: "b", changes: { "b.ts": "b\n" } });

    assert.equal(await b.resolve("main"), commit);
    await assert.rejects(a.commit({ expect: start, message: "a", changes: { "b.ts": "b\n" } }), /read-only/);
  });
});

describe("a removed repository", () => {
  it("refuses whoever still holds it, and leaves no row", async () => {
    const { sql, fleet: f } = await fleet();
    const a = await f.create("a");
    const { commit: start } = await a.commit({ expect: null, message: "start", changes: TEMPLATE });

    const racing = Promise.allSettled(Array.from({ length: 8 }, (_, i) => a.commit({ branch: `b${i}`, expect: null, message: "racing", changes: TEMPLATE })));

    await f.remove("a");
    await racing;
    await assert.rejects(a.commit({ expect: start, message: "late", changes: { "b.ts": "b\n" } }), /was removed/);
    await assert.rejects(f.remove("a"), /no repository is named a/);

    for (const table of TABLES) assert.equal(await rows(sql, `fleet_${table}`), 0, table);
  });

  it("whose removal stopped half-way takes no write and gives up its name once removed again", async () => {
    const inner = memorySql();
    let failing = false;

    const f = new Fleet({
      execute: (query, ...params) => inner.execute(query, ...params),
      transaction: (work) => (failing ? Promise.reject(new Error("the host stopped")) : inner.transaction(work)),
    });

    await f.migrate();

    const a = await f.create("a");
    const { commit: start } = await a.commit({ expect: null, message: "start", changes: TEMPLATE });

    failing = true;
    await assert.rejects(f.remove("a"), /the host stopped/);
    failing = false;
    await assert.rejects(a.commit({ expect: start, message: "late", changes: { "b.ts": "b\n" } }), /was deleted/);
    await assert.rejects(f.create("a"), /a repository is named a already/);
    await f.remove("a");

    for (const table of TABLES) assert.equal(await rows(inner, `fleet_${table}`), 0, table);

    assert.equal((await (await f.create("a")).refs()).size, 0);
  });

  it("goes in steps, none of which writes more rows than a step may", async () => {
    let most = 0;

    const { sql, fleet: f } = await fleet({
      committed: (n) => {
        most = Math.max(most, n);
      },
    });

    const git = new Git();

    git.write("f/0", "0\n");

    for (let i = 1; i < 1_500; i++) writeFileSync(join(git.dir, `f/${i}`), `${i}\n`);

    git.commit("many");

    const a = await f.create("a");

    await push(git, a, ["main"]);
    await a.gc();
    assert.equal(await rows(sql, "fleet_pool"), 1_503);
    most = 0;
    await f.remove("a");
    assert.deepEqual({ left: await rows(sql, "fleet_pool"), withinStep: most <= 1_000 }, { left: 0, withinStep: true });
  });
});

it("gc leaves a pack whose objects would take far more room unpacked", async () => {
  const { sql, fleet: f } = await fleet();
  const git = new Git();
  const lines = Array.from({ length: 4_000 }, (_, i) => `line ${i} ${hashObject("blob", Buffer.from(String(i)))}`);

  for (let v = 0; v < 20; v++) {
    lines[v * 7] = `edited ${v}`;
    git.write("big.txt", lines.join("\n"));
    git.commit(`v${v}`);
  }

  const a = await f.create("a");

  await push(git, a, ["main"]);
  await a.gc();
  assert.deepEqual({ packs: await rows(sql, "fleet_packs"), unpacked: await rows(sql, "fleet_pool") }, { packs: 1, unpacked: 0 });
  await readsAsGitDoes(a, git, "big.txt", 20);
});

it("a file edited in each of 40 pushes reads at every version, in its repository and in a fork of it, and a neighbour's whole copies stay the neighbour's", async () => {
  const { sql, fleet: f } = await fleet();
  const git = new Git();
  const lines = Array.from({ length: 8_000 }, (_, i) => hashObject("blob", Buffer.from(String(i))));
  const [a, b] = [await f.create("a"), await f.create("b")];

  for (let v = 0; v < 40; v++) {
    lines[v * 31] = `edited ${v}`;
    git.write("big.txt", lines.join("\n"));

    const tip = git.commit(`v${v}`);
    const had = v === 0 ? [] : [`^${git.run("rev-parse", "main~1")}`];

    for (const repo of [a, b]) assert.equal((await repo.receive(git.pack([tip, ...had], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: await repo.resolve("main"), to: tip }])).results[0]?.ok, true);
  }

  assert.ok(await rows(sql, "fleet_whole_bases WHERE repo = 1") > 0);
  await sql.execute("UPDATE fleet_whole_bases SET z = ? WHERE repo = 2", deflateSync("not what git has"));
  await readsAsGitDoes(await new Fleet(sql).repository("a"), git, "big.txt", 40);
  await f.fork("a", "c");
  await f.remove("a");
  assert.equal(await rows(sql, "fleet_whole_bases WHERE repo = 1"), 0);
  await readsAsGitDoes(await f.repository("c"), git, "big.txt", 40);
});

it("gc waits for a clone still being sent, though its repository was put away and JavaScript's own collection ran", async () => {
  const { fleet: f } = await fleet();
  const { commit } = await (await f.create("a")).commit({ expect: null, message: "start", changes: TEMPLATE });
  const stream = await (await f.repository("a")).send([commit], [], { ofs: true, thin: false });

  for (let i = 0; i < 70; i++) await f.create(`other${i}`);

  await new Promise((later) => setTimeout(later, 10));
  collect();

  assert.deepEqual(await (await f.repository("a")).gc(0), { deferred: "requests under way" });

  for await (const _ of stream.chunks);

  assert.ok("deleted" in await (await f.repository("a")).gc(0));
});

it("two objects of one id in one write keep the first, as a repository of its own does", async () => {
  const { sql, fleet: f } = await fleet();
  const oid = "ab".repeat(20);

  await f.create("a");
  await scopedSql(sql, 1).execute(STATEMENTS.putObjects.text.replace("{values}", "(?, ?, ?, ?), (?, ?, ?, ?)"), oid, "blob", 3, deflateSync("one"), oid, "blob", 3, deflateSync("two"));
  assert.equal(text(await (await f.repository("a")).readBlob(oid)), "one");
});

it("a repository in use is the same one for whoever asks for it, however many others were opened since", async () => {
  const { fleet: f } = await fleet();
  const a = await f.create("a");

  for (let i = 0; i < 70; i++) await f.create(`other${i}`);

  assert.equal(await f.repository("a"), a);
});

it("a planted object with a colliding SHA-1 id is not read by a neighbour that stores the real one", async () => {
  const { sql, fleet: f } = await fleet();
  const b = await f.create("b");
  const real = Buffer.from(TEMPLATE["package.json"]);
  const oid = hashObject("blob", real);

  await sql.execute("INSERT INTO fleet_pool (oid, strong, type, size, z) VALUES (?, x'00', 'blob', 4, x'00')", oid);
  await b.commit({ expect: null, message: "b", changes: TEMPLATE });
  assert.equal(text(await b.read("main", "package.json")), "{}\n");
});

