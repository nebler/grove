import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { Git, fetchInto, hashObject, memorySql, push, text } from "grove-store/testing";
import { Fleet, replaceEverywhere } from "../src/index.js";
import { objectIn, pushTree, treeIn } from "./trees.js";

const BAD = "export const version = '1.0.0';\n";
const GOOD = "export const version = '1.0.1';\n";
const FIX = { oid: hashObject("blob", Buffer.from(BAD)), content: GOOD, message: "Fix the version" };

async function fleet() {
  const made = new Fleet(memorySql());

  await made.migrate();

  return made;
}

async function appOf(f: Fleet, name: string, changes: Record<string, string>) {
  const repo = await f.create(name);

  return { repo, tip: (await repo.commit({ expect: null, message: "start", changes })).commit };
}

it("a file replaced everywhere is replaced at every path of every default branch that has it, and nowhere else", async () => {
  const f = await fleet();
  const twice = await appOf(f, "twice", { "lib/v.ts": BAD, "copy/of/v.ts": BAD, "app.ts": "1\n" });
  const own = await appOf(f, "own", { "lib/v.ts": "mine\n" });
  const before = await appOf(f, "before", { "lib/v.ts": BAD });
  const { commit: moved } = await before.repo.commit({ expect: before.tip, message: "moved on", changes: { "lib/v.ts": "newer\n" } });
  const { replaced, failed } = await f.replaceEverywhere(FIX);

  assert.deepEqual({ replaced: replaced.map(({ name, paths }) => ({ name, paths })), failed }, { replaced: [{ name: "twice", paths: ["copy/of/v.ts", "lib/v.ts"] }], failed: [] });
  assert.deepEqual(await twice.repo.diff(twice.tip, "main"), [{ path: "copy/of/v.ts", status: "modified" }, { path: "lib/v.ts", status: "modified" }]);
  assert.equal(text(await twice.repo.read("main", "lib/v.ts")), GOOD);
  assert.deepEqual([await own.repo.resolve("main"), await before.repo.resolve("main")], [own.tip, moved]);
  assert.deepEqual(await f.replaceEverywhere(FIX), { replaced: [], failed: [] });
});

it("git agrees with the commit made: an executable stays one, and a link with the same bytes is left alone", async () => {
  const f = await fleet();
  const git = new Git();

  git.write("run.sh", BAD);
  git.run("add", "-A");
  git.run("update-index", "--chmod=+x", "run.sh");
  symlinkSync(BAD, join(git.dir, "link"));
  git.run("add", "link");
  git.run("commit", "-q", "-m", "start");

  const repo = await f.create("a");

  await push(git, repo, ["main"]);

  const { replaced: [done] } = await f.replaceEverywhere(FIX);
  const commit = done?.commit ?? "";

  git.bytes((await fetchInto(repo, [commit])).pack, "index-pack", "--stdin", "--strict");
  assert.equal(git.run("diff", "--raw", "--abbrev=4", "HEAD", commit), `:100755 100755 ${FIX.oid.slice(0, 4)} ${hashObject("blob", Buffer.from(GOOD)).slice(0, 4)} M\trun.sh`);
});

it("a repository that cannot be changed is reported, and the others are changed", async () => {
  const f = await fleet();

  await appOf(f, "a", { "v.ts": BAD });
  await (await appOf(f, "closed", { "v.ts": BAD })).repo.seal({ defaultBranchOnly: false, readOnly: true });

  const { replaced, failed } = await f.replaceEverywhere(FIX);

  assert.deepEqual({ replaced: replaced.map((r) => r.name), failed }, { replaced: ["a"], failed: [{ name: "closed", reason: "repository is read-only" }] });
});

it("each replacement is reported once its commit can be read, and a report that throws changes nothing", async () => {
  const f = await fleet();
  const told: string[] = [];

  for (const name of ["a", "b"]) await appOf(f, name, { "v.ts": BAD });

  const { replaced, failed } = await f.replaceEverywhere(FIX, {
    onReplaced: ({ name, commit }) => {
      told.push(`${name} ${commit}`);
      throw new Error("the listener is gone");
    },
  });

  const tips = await Promise.all(["a", "b"].map(async (name) => `${name} ${await (await f.repository(name)).resolve("main")}`));

  assert.deepEqual({ told: told.toSorted(), replaced: replaced.length, failed }, { told: tips, replaced: 2, failed: [] });
});

it("a commit that lands while the file is being replaced is kept, and the file is replaced on top of it", async () => {
  const f = await fleet();
  const apps = await Promise.all(Array.from({ length: 40 }, (_, i) => appOf(f, `r${String(i).padStart(2, "0")}`, { "v.ts": BAD, "n.ts": `${i}\n` })));

  const [result, ...landed] = await Promise.all([
    f.replaceEverywhere(FIX),
    ...apps.map(({ repo, tip }) => repo.commit({ expect: tip, message: "meanwhile", changes: { "late.ts": "late\n" } }).then((c) => c.commit, () => null)),
  ]);

  assert.deepEqual({ replaced: result.replaced.length, failed: result.failed }, { replaced: 40, failed: [] });

  assert.ok(landed.some((commit) => commit !== null));

  for (const [i, { repo }] of apps.entries()) {
    const landing = landed[i];

    assert.equal(text(await repo.read("main", "v.ts")), GOOD);

    if (landing) assert.ok((await repo.log("main")).some((c) => c.oid === landing));
  }
});

it("a repository whose folders nest past the limit is refused, not walked without end", async () => {
  const f = await fleet();

  await appOf(f, "deep", { [`${"d/".repeat(300)}v.ts`]: BAD });

  const { failed } = await f.replaceEverywhere(FIX);

  assert.deepEqual(failed, [{ name: "deep", reason: "its folders are more than 256 deep" }]);
});

it("a folder that gc took while one repository was searched hides no file of the others that have the folder", async () => {
  const f = await fleet();
  const { repo: a } = await appOf(f, "a", { "lib/v.ts": BAD });
  const b = await f.fork("a", "b");
  const read = a.readTree.bind(a);
  let gone = 2;

  a.readTree = async (oid) => (gone-- > 0 ? null : read(oid));

  const { replaced, failed } = await replaceEverywhere(["a", "b"], async (name) => (name === "a" ? a : b), FIX);

  assert.deepEqual({ replaced: replaced.map((r) => r.name).sort(), failed }, { replaced: ["a", "b"], failed: [] });
});

it("a file with git's old mode 100664 is replaced too, and a submodule with the file's id is not", async () => {
  const f = await fleet();
  const git = new Git();
  const blob = objectIn(git, "blob", Buffer.from(BAD));
  const [old, sub] = [await f.create("old"), await f.create("sub")];

  await pushTree(git, old, treeIn(git, [["100664", "a.ts", blob], ["100644", "b.ts", blob]]));

  const untouched = await pushTree(git, sub, treeIn(git, [["160000", "v.ts", blob]]));

  assert.deepEqual((await f.replaceEverywhere(FIX)).replaced.map(({ name, paths }) => ({ name, paths })), [{ name: "old", paths: ["a.ts", "b.ts"] }]);
  assert.deepEqual([text(await old.read("main", "a.ts")), await sub.resolve("main")], [GOOD, untouched]);
});

it("folders that hold the same folder twice, 40 levels deep, are searched once each, and refused if the file is at too many paths", async () => {
  const f = await fleet();
  const git = new Git();
  const [empty, full] = [await f.create("empty"), await f.create("full")];

  const nested = (name: string, body: string) => Array.from({ length: 40 }).reduce<string>((tree) => treeIn(git, [["40000", "a", tree], ["40000", "b", tree]]), treeIn(git, [["100644", name, objectIn(git, "blob", Buffer.from(body))]]));

  await pushTree(git, empty, nested("other.ts", "other\n"));
  await pushTree(git, full, nested("v.ts", BAD));
  await appOf(f, "small", { "v.ts": BAD });

  const { replaced, failed } = await replaceEverywhere(["empty", "full", "small"], (name) => f.repository(name), FIX);

  assert.deepEqual({ replaced: replaced.map((r) => r.name), failed }, { replaced: ["small"], failed: [{ name: "full", reason: "it holds the file at more than 1000 paths" }] });
});

it("folders whose names add up to more than a path may hold are refused", async () => {
  const f = await fleet();
  const git = new Git();
  const file = treeIn(git, [["100644", "v.ts", objectIn(git, "blob", Buffer.from(BAD))]]);

  await pushTree(git, await f.create("long"), treeIn(git, [["40000", "n".repeat(3_000), treeIn(git, [["40000", "n".repeat(3_000), file]])]]));

  assert.deepEqual((await f.replaceEverywhere(FIX)).failed, [{ name: "long", reason: "a path to the file is over 4096 bytes" }]);
});
