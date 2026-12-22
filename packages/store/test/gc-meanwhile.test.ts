import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { clonedAsGitHas, fetchInto, newRepo, smallPushes } from "./repos.js";
import { forkSql, memorySql } from "./sqlite.js";

const MAIN = "refs/heads/main";
const GONE = "refs/heads/gone";
const BACK = "refs/heads/back";

interface Built {
  git: Git;
  disk: Sql;
  main: string;
  gone: string;
}

function paused(inner: Sql) {
  let seen = 0;
  let at = 0;
  let run: (() => void) | undefined;

  const step = () => {
    if (++seen !== at) return;

    run?.();
  };

  const wrap = (sql: Sql): Sql => ({
    execute: (q, ...p) => {
      step();

      return sql.execute(q, ...p);
    },
    transaction: (fn) => {
      step();

      return sql.transaction(fn);
    },
  });

  return { sql: wrap(inner), seen: () => seen, arm: (n: number, fn: () => void) => ((seen = 0), (at = n), (run = fn)) };
}

const lines = (n: number, tail: string) => Array.from({ length: 1500 }, (_, k) => `line ${k} ${k % 97 === n ? tail : ""}\n`).join("");

async function built(): Promise<Built> {
  const git = new Git();
  const disk = memorySql();
  const repo = await newRepo(disk);

  for (let i = 0; i < 4; i++) {
    git.write("f.txt", lines(i, `main ${i}`));
    git.write(`d${i}/g.txt`, `${i}\n`);
    git.commit(`main ${i}`);
  }

  const main = git.run("rev-parse", "main");

  git.run("checkout", "-q", "-b", "gone");

  for (let i = 0; i < 4; i++) {
    git.write("f.txt", lines(10 + i, `gone ${i}`));
    git.write(`gone/deep/g${i}.bin`, randomBytes(2000));
    git.commit(`gone ${i}`);
  }

  const gone = git.run("rev-parse", "gone");

  await repo.receive(git.pack([main, gone], "--delta-base-offset"), [{ name: MAIN, expect: null, to: main }, { name: GONE, expect: null, to: gone }]);
  await repo.updateRefs([{ name: GONE, expect: gone, to: null }]);
  git.run("checkout", "-q", "main");

  return { git, disk, main, gone };
}

interface Meanwhile {
  what: string;
  run(b: Built, repo: Repository): Promise<{ ref: string; tip: string } | undefined>;
}

const warned: string[] = [];

async function landed(repo: Repository, git: Git, pack: Buffer, move: { name: string; expect: string | null; to: string }) {
  const r = await repo.receive(pack, [move]);

  if (r.results[0]?.ok !== true) {
    assert.match(warned.at(-1) ?? "", /no base|missing/);

    return undefined;
  }

  return { ref: move.name, tip: move.to };
}

const moved = async (repo: Repository, name: string, expect: string | null, to: string) => {
  const [r] = (await repo.updateRefs([{ name, expect, to }])).results;

  return r?.ok ? { ref: name, tip: to } : undefined;
};

const MEANWHILE: Meanwhile[] = [
  { what: "the deleted branch is put back", run: ({ gone }, repo) => moved(repo, BACK, null, gone) },
  { what: "a branch is put on an older commit of the deleted one", run: ({ git, gone }, repo) => moved(repo, BACK, null, git.run("rev-parse", `${gone}~2`)) },
  {
    what: "a commit on the deleted branch's tip is pushed, its files deltas on that tip's",
    run: async ({ git, gone }, repo) => {
      git.run("checkout", "-q", "--detach", gone);
      git.write("f.txt", lines(40, "on the tip"));

      const tip = git.commit("on the deleted tip");

      return landed(repo, git, git.pack([tip, `^${gone}`], "--thin", "--delta-base-offset"), { name: BACK, expect: null, to: tip });
    },
  },
  {
    what: "a commit on the main branch is pushed whose file is a delta on one only the deleted branch has",
    run: async ({ git, main, gone }, repo) => {
      git.run("checkout", "-q", "--detach", main);
      git.write("f.txt", `${git.bytes(Buffer.alloc(0), "show", `${gone}:f.txt`).toString()}and more\n`);

      const tip = git.commit("leans on what dies");
      const wanted = git.run("rev-list", "--objects", tip, `^${main}`).split("\n").map((l) => l.slice(0, 40));
      const pack = git.bytes(Buffer.from(`-${gone}\n${wanted.join("\n")}\n`), "pack-objects", "--stdout", "-q", "--delta-base-offset");

      return landed(repo, git, pack, { name: MAIN, expect: main, to: tip });
    },
  },
  {
    what: "only the deleted branch's last blob is resent, in a new commit on main",
    run: async ({ git, main, gone }, repo) => {
      git.run("checkout", "-q", "--detach", main);
      git.write("again.bin", git.bytes(Buffer.alloc(0), "show", `${gone}:gone/deep/g3.bin`));

      const tip = git.commit("resends a blob");

      return landed(repo, git, git.pack([tip, `^${main}`], "--delta-base-offset"), { name: MAIN, expect: main, to: tip });
    },
  },
  {
    what: "a new branch is pushed and deleted again",
    run: async ({ git, main }, repo) => {
      git.run("checkout", "-q", "--detach", main);
      git.write("brief.txt", "brief\n");

      const tip = git.commit("brief");

      await repo.receive(git.pack([tip, `^${main}`], "--delta-base-offset"), [{ name: BACK, expect: null, to: tip }]);
      await repo.updateRefs([{ name: BACK, expect: tip, to: null }]);

      return undefined;
    },
  },
  {
    what: "the file API commits",
    run: async ({ git, main }, repo) => {
      const { commit } = await repo.commit({ branch: "main", expect: main, changes: { "f.txt": lines(3, "by the file API"), "new/x.txt": "x\n" }, message: "by the file API" });

      git.bytes((await fetchInto(repo, [commit], [main])).pack, "index-pack", "--stdin", "--fix-thin");

      return { ref: MAIN, tip: commit };
    },
  },
  {
    what: "main is forced back a commit",
    run: ({ git, main }, repo) => moved(repo, MAIN, main, git.run("rev-parse", `${main}~1`)),
  },
];

async function readsEveryFile(repo: Repository, git: Git, tip: string) {
  for (const path of git.run("ls-tree", "-r", "--name-only", tip).split("\n")) {
    assert.ok(git.bytes(Buffer.alloc(0), "show", `${tip}:${path}`).equals(Buffer.from((await repo.read(tip, path)) ?? "")), path);
  }
}

describe("a gc of a deleted branch while other requests run", { concurrency: 4 }, () => {
  for (const { what, run } of MEANWHILE) {
    it(`${what}, begun before one after another of its statements: what lands is whole, and the next gc leaves what git keeps`, async () => {
      const b = await built();

      try {
        let steps = 0;

        for (let at = 1; ; at += 5) {
          b.git.run("checkout", "-q", "-f", "main");

          const pause = paused(await forkSql(b.disk));
          const repo = new Repository(pause.sql, { log: { info: () => {}, warn: (m, f) => void warned.push(`${m} ${JSON.stringify(f)}`) } });
          await repo.init({ defaultBranch: "main" });
          let begun: Promise<{ ref: string; tip: string } | undefined> | undefined;

          pause.arm(at, () => void (begun = run(b, repo)));

          const gc = await repo.gc();

          if (begun === undefined) break;

          steps++;
          assert.ok("deleted" in gc, JSON.stringify(gc));

          const kept = await begun;
          const refs = await repo.refs();

          if (kept !== undefined) assert.equal(refs.get(kept.ref), kept.tip, `at ${at}`);

          for (const ref of b.git.run("for-each-ref", "--format=%(refname)").split("\n").filter(Boolean)) b.git.run("update-ref", "-d", ref);

          for (const [name, oid] of refs) b.git.run("update-ref", name, oid);

          b.git.run("symbolic-ref", "HEAD", MAIN);

          const fresh = await newRepo(pause.sql);

          for (const tip of new Set(refs.values())) await readsEveryFile(fresh, b.git, tip);

          await clonedAsGitHas(fresh, b.git);

          for (let again = 0; again < 3 && (await fresh.needsGc()); again++) await fresh.gc();

          assert.equal(await fresh.needsGc(), false, `at ${at}`);

          for (const tip of new Set(refs.values())) await readsEveryFile(await newRepo(pause.sql), b.git, tip);

          await clonedAsGitHas(await newRepo(pause.sql), b.git);

          const left = await pause.sql.execute<{ n: number }>("SELECT (SELECT count(*) FROM located) + (SELECT count(*) FROM objects) AS n");

          assert.equal(left[0]?.n, b.git.run("rev-list", "--objects", "--all").split("\n").length, `at ${at}`);
          b.git.run("update-ref", MAIN, b.main);
          b.git.run("update-ref", "refs/heads/gone", b.gone);
          b.git.run("symbolic-ref", "HEAD", MAIN);
        }

        assert.ok(steps > 6, `${steps} steps`);
      } finally {
        b.git.remove();
      }
    });
  }

  it("the host's event loop turns while it walks, though a database in the same process answers every statement at once", async () => {
    const git = new Git();

    try {
      const sql = memorySql();
      const repo = await newRepo(sql);

      await smallPushes(git, repo, 200);
      await sql.execute("DELETE FROM meta WHERE k = 'clean'");

      let turns = 0;
      let going = true;

      const turn = () => {
        turns++;

        if (going) setImmediate(turn);
      };

      setImmediate(turn);

      const gc = await repo.gc();

      going = false;
      assert.ok("ms" in gc);

      const { ms } = gc;

      assert.ok(turns >= ms / 50, `${turns} turns in ${ms} ms`);
    } finally {
      git.remove();
    }
  });

  it("pushes land while it walks, however long that takes", async () => {
    const b = await built();
    let open: (() => void) | undefined;
    let walking: (() => void) | undefined;
    const walk = new Promise<void>((r) => (walking = r));
    const go = new Promise<void>((r) => (open = r));

    try {
      const sql: Sql = {
        execute: async (q, ...p) => {
          if (q.includes("SELECT oid AS k, oid, size, type FROM objects")) {
            walking?.();
            await go;
          }

          return b.disk.execute(q, ...p);
        },
        transaction: (fn) => b.disk.transaction(fn),
      };

      const repo = await newRepo(sql);
      const gc = repo.gc();

      await walk;
      b.git.write("meanwhile.txt", "landed\n");

      const tip = b.git.commit("meanwhile");

      assert.deepEqual((await repo.receive(b.git.pack([tip, `^${b.main}`], "--delta-base-offset"), [{ name: MAIN, expect: b.main, to: tip }])).results.map((r) => r.ok), [true]);
      assert.equal(Buffer.from((await repo.read("main", "meanwhile.txt")) ?? "").toString(), "landed\n");
      open?.();
      assert.ok("deleted" in (await gc));
      b.git.run("branch", "-q", "-D", "gone");
      await clonedAsGitHas(repo, b.git);
      assert.equal(await repo.needsGc(), false);
    } finally {
      open?.();
      b.git.remove();
    }
  });
});
