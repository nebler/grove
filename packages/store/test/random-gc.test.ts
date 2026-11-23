import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { describe, it } from "node:test";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, fetchInto, livePacks, newRepo, storedPack } from "./repos.js";
import { forkSql, memorySql } from "./sqlite.js";

interface Replica {
  disk: Sql;
  sql: Sql;
  arm(n: number): void;
  git: Git;
}

function replica(disk: Sql, git: Git): Replica {
  let left = 0;

  const sql: Sql = {
    execute: (q, ...p) => disk.execute(q, ...p),
    transaction: (fn) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : disk.transaction(fn)),
  };

  return { disk, sql, arm: (n) => (left = n), git };
}

function random(seed: number) {
  let a = seed;

  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;

    let t = Math.imul(a ^ (a >>> 15), 1 | a);

    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
}

const branches = (git: Git) => git.run("for-each-ref", "--format=%(refname)", "refs/heads/").split("\n").filter(Boolean);
const tipOf = (git: Git, ref: string) => git.run("rev-parse", ref);

function edit(git: Git, pick: (n: number) => number, step: number) {
  for (let k = 1 + pick(3); k > 0; k--) {
    const file = `d${pick(3)}/f${pick(8)}`;

    git.write(file, pick(5) === 0 ? Buffer.from(Array.from({ length: 30_000 }, () => pick(256))) : `${step} ${k}\n${"line\n".repeat(pick(400))}`);
  }
}

async function pushed(r: Replica, pick: (n: number) => number, step: number) {
  const names = branches(r.git);
  const name = pick(3) === 0 ? `refs/heads/b${step}` : names[pick(names.length)] ?? "refs/heads/main";
  const from = names.includes(name) ? name : names[pick(names.length)] ?? "refs/heads/main";
  const had = (await (await newRepo(r.sql)).refs()).get(name) ?? null;

  r.git.run("checkout", "-q", "-f", "-B", name.slice("refs/heads/".length), tipOf(r.git, from));

  for (let c = 1 + pick(2); c > 0; c--) {
    edit(r.git, pick, step);
    r.git.commit(`step ${step} commit ${c}`);
  }

  const tip = tipOf(r.git, "HEAD");
  const known = [...new Set((await (await newRepo(r.sql)).refs()).values())].map((o) => `^${o}`);
  const result = await (await newRepo(r.sql)).receive(r.git.pack([tip, ...known], "--delta-base-offset", "--thin"), [{ name, expect: had, to: tip }]);

  assert.deepEqual(result.results.map((x) => x.ok), [true]);
}

async function fileCommitted(r: Replica, pick: (n: number) => number, step: number) {
  const names = branches(r.git);
  const name = names[pick(names.length)] ?? "refs/heads/main";
  const repo = await newRepo(r.sql);
  const had = tipOf(r.git, name);
  const { commit } = await repo.commit({ branch: name, expect: had, changes: { [`d${pick(3)}/f${pick(8)}`]: `file api ${step}\n` }, message: `file api ${step}` });

  r.git.bytes((await fetchInto(await newRepo(r.sql), [commit], [had])).pack, "index-pack", "--stdin", "--fix-thin");
  r.git.run("update-ref", name, commit);
}

async function moved(r: Replica, pick: (n: number) => number) {
  const names = branches(r.git);
  const name = names[pick(names.length)] ?? "refs/heads/main";
  const back = r.git.run("rev-list", "--max-count=4", name).split("\n");
  const to = back[pick(back.length)] ?? tipOf(r.git, name);

  await (await newRepo(r.sql)).updateRefs([{ name, expect: tipOf(r.git, name), to }]);
  r.git.run("update-ref", name, to);
}

async function deleted(r: Replica, pick: (n: number) => number) {
  const names = branches(r.git).filter((n) => n !== "refs/heads/main");
  const name = names[pick(names.length)];

  if (name === undefined) return;

  r.git.run("checkout", "-q", "--detach");
  await (await newRepo(r.sql)).updateRefs([{ name, expect: tipOf(r.git, name), to: null }]);
  r.git.run("update-ref", "-d", name);
}

async function forked(r: Replica, pick: (n: number) => number): Promise<Replica> {
  const git = new Git();

  cpSync(`${r.git.dir}/.git`, `${git.dir}/.git`, { recursive: true });

  const fork = replica(await forkSql(r.disk), git);
  const defaultBranchOnly = pick(2) === 0;

  await (await newRepo(fork.sql)).seal({ readOnly: false, defaultBranchOnly });

  if (defaultBranchOnly) {
    git.run("checkout", "-q", "--detach");

    for (const name of branches(git)) if (name !== "refs/heads/main") git.run("update-ref", "-d", name);
  }

  return fork;
}

async function collected(r: Replica, pick: (n: number) => number): Promise<number> {
  const before = new Set(await livePacks(r.disk));

  r.arm(pick(2) === 0 ? 1 + pick(40) : 0);

  const gc = await (await newRepo(r.sql)).gc().then((g) => ("repacked" in g ? g.repacked : 0), (e: Error) => {
    if (e.message !== "killed") throw e;

    return 0;
  });

  r.arm(0);

  for (const p of await livePacks(r.disk)) if (!before.has(p)) r.git.bytes(await storedPack(r.disk, p), "index-pack", "--strict", "--fix-thin", "--stdin");

  return gc;
}

async function agrees(r: Replica) {
  const fresh = await newRepo(r.sql);
  const git = new Map(r.git.run("for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter(Boolean).map((l) => [l.slice(0, -41), l.slice(-40)]));

  assert.deepEqual(await fresh.refs(), git);
  await clonedAsGitHas(fresh, r.git);
}

describe("random histories, gc killed at random transactions, judged after every step against git given the same operations", { concurrency: true }, () => {
  for (const seed of [2, 3, 6]) {
    it(`seed ${seed}: 50 steps`, async () => {
      const pick = random(seed);
      const first = replica(memorySql(), new Git());
      const replicas = [first];
      const log: string[] = [];
      let repacked = 0;

      await newRepo(first.sql);
      first.git.write("README", "first\n");
      first.git.commit("first");
      await (await newRepo(first.sql)).receive(first.git.pack(["main"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: tipOf(first.git, "main") }]);

      try {
        for (let step = 0; step < 50; step++) {
          const r = replicas[pick(replicas.length)] ?? first;
          const op = ["push", "push", "push", "push", "push", "push", "file", "move", "move", "delete", "fork", "gc", "gc"][pick(13)] ?? "gc";

          log.push(`${step}: ${op} on replica ${replicas.indexOf(r)}`);

          if (op === "push") await pushed(r, pick, step);
          else if (op === "file") await fileCommitted(r, pick, step);
          else if (op === "move") await moved(r, pick);
          else if (op === "delete") await deleted(r, pick);
          else if (op === "fork" && replicas.length < 2) replicas.push(await forked(r, pick));
          else repacked += await collected(r, pick);

          await agrees(op === "fork" ? replicas.at(-1) ?? first : r);
        }

        for (const each of replicas) {
          repacked += await collected(each, () => 1);
          await agrees(each);
        }

        assert.ok(repacked > 0, "no gc rewrote a pack");
      } catch (e) {
        throw new Error(`${log.join("; ")}: ${e instanceof Error ? e.stack : String(e)}`);
      } finally {
        for (const each of replicas) each.git.remove();
      }
    });
  }
});
