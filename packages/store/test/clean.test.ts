import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import type { Hooks, Log } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { LimitError } from "../src/errors.js";
import { dbOf, fetchInto, meterOf, push } from "./repos.js";
import { forkSql, memorySql, spied } from "./sqlite.js";

const LIMITS = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
const BAD_MODULES = '[submodule "lib"]\n\tpath = lib\n\turl = -x\n';

interface Watched {
  repo: Repository;
  sql: Sql;
  paths: string[];
}

async function watched(sql: Sql = memorySql(), hooks: Hooks = {}): Promise<Watched> {
  const paths: string[] = [];
  const log: Log = { info: (m, f) => (m === "fetch planned" ? void paths.push(f?.stored === true ? "stored" : "walk") : undefined), warn: () => {} };
  const repo = new Repository(sql, { log, hooks, limits: LIMITS });

  await repo.init({ defaultBranch: "main" });

  return { repo, sql, paths };
}

async function cloned(w: Watched): Promise<{ path: string | undefined; objects: number; reachable: number }> {
  const refs = await w.repo.refs();
  const { objects, pack } = await fetchInto(w.repo, [...new Set(refs.values())]);
  const g = new Git();

  try {
    g.bytes(pack, "index-pack", "--strict", "--stdin");

    for (const [name, oid] of refs) g.run("update-ref", name, oid);

    g.run("fsck", "--full", "--strict", "--no-dangling");

    return { path: w.paths.at(-1), objects, reachable: g.run("rev-list", "--objects", "--all").split("\n").length };
  } finally {
    g.remove();
  }
}

const reach = (git: Git, ...tips: string[]) => git.run("rev-list", "--objects", ...tips).split("\n").length;

function history(git: Git, commits: number, from = 0) {
  for (let i = from; i < from + commits; i++) {
    git.write("notes.txt", Array.from({ length: 200 + 20 * i }, (_, k) => `note ${k} of commit ${i}\n`).join(""));
    git.write(`dir${i % 3}/f${i}.txt`, `${i}\n`);
    git.commit(`c${i}`);
  }
}

function killable() {
  const inner = memorySql();
  let left = 0;
  const sql: Sql = { execute: (q, ...p) => inner.execute(q, ...p), transaction: (fn) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : inner.transaction(fn)) };

  return { sql, arm: (n: number) => (left = n) };
}

function branchesOffMain(git: Git, names: string[]): string[] {
  for (const b of names) {
    git.run("checkout", "-q", "-b", b, "main");
    git.write(`${b}.txt`, `${b}\n`);
    git.commit(b);
  }

  return names.map((b) => git.run("rev-parse", b));
}

async function oneMoveRefused(w: Watched, git: Git, main: string, [x = "", y = ""]: string[]) {
  await w.repo.receive(git.pack([x, y, `^${main}`], "--delta-base-offset"), [{ name: "refs/heads/x", expect: null, to: x }, { name: "refs/heads/y", expect: "1".repeat(40), to: y }]);
}

async function thinnedByGc(w: Watched, git: Git): Promise<string> {
  history(git, 6);

  const [x = "", y = ""] = branchesOffMain(git, ["x", "y"]);
  const moves = [{ name: "refs/heads/main", expect: null, to: git.run("rev-parse", "main") }, { name: "refs/heads/x", expect: null, to: x }, { name: "refs/heads/y", expect: "1".repeat(40), to: y }];

  await w.repo.receive(git.pack(["main", x, y], "--delta-base-offset"), moves);
  assert.ok("deleted" in (await w.repo.gc()));

  return x;
}

function versionsAroundADeadBlob(git: Git) {
  const text = Array.from({ length: 2000 }, (_, k) => `line ${k} of a file that changes a little\n`).join("");

  for (const [i, last] of ["", "one more line\n", "two more lines\n"].entries()) {
    git.write("f.txt", `${text}${last}`);
    git.commit(`v${i}`);
  }

  const tip = git.run("rev-parse", "HEAD");

  git.run("checkout", "-q", "-b", "side");
  git.write("side.bin", randomBytes(40_000));

  const side = git.commit("side");
  const [newest = "", ...older] = ["main:f.txt", "main~1:f.txt", "main~2:f.txt"].map((r) => git.run("rev-parse", r));
  const dead = git.run("rev-parse", "side:side.bin");
  const others = git.run("rev-list", "--objects", side).split("\n").map((l) => l.slice(0, 40)).filter((id) => ![newest, ...older, dead].includes(id));
  const pack = git.bytes(Buffer.from(`${[...others, newest, dead, ...older].join("\n")}\n`), "pack-objects", "--stdout", "-q", "--delta-base-offset");

  return { tip, side, older, pack };
}

function deltaBases(pack: Buffer, ids: string[]): (string | undefined)[] {
  const g = new Git();

  try {
    g.write("p.pack", pack);
    g.run("index-pack", "--strict", `${g.dir}/p.pack`);

    const lines = g.run("verify-pack", "-v", `${g.dir}/p.idx`).split("\n");

    return ids.map((id) => {
      const fields = lines.find((l) => l.startsWith(id))?.split(/\s+/) ?? [];

      return fields.length === 7 ? fields[6] : undefined;
    });
  } finally {
    g.remove();
  }
}

describe("a clean clone: the stored packs as they are", () => {
  it("a file-API commit keeps the repository clean: its three loose objects follow the packs", async () => {
    const git = new Git();
    const w = await watched();

    try {
      history(git, 5);
      assert.equal((await push(git, w.repo, ["main"])).unpack, "ok");
      await w.repo.commit({ expect: "any", changes: { "new.txt": "new\n" }, message: "by the file API" });

      const n = reach(git, "main") + 3;

      assert.deepEqual(await cloned(w), { path: "stored", objects: n, reachable: n });
    } finally {
      git.remove();
    }
  });

  const events: { what: string; next?: string; tips: (git: Git) => string[]; event: (w: Watched, git: Git) => Promise<void> }[] = [
    {
      what: "a branch deleted",
      tips: (git) => [git.run("rev-parse", "main")],
      event: async (w, git) => void (await w.repo.updateRefs([{ name: "refs/heads/side", expect: git.run("rev-parse", "side"), to: null }])),
    },
    {
      what: "a branch forced back two commits",
      tips: (git) => [git.run("rev-parse", "main~2"), git.run("rev-parse", "side")],
      event: async (w, git) => void (await w.repo.updateRefs([{ name: "refs/heads/main", expect: git.run("rev-parse", "main"), to: git.run("rev-parse", "main~2") }])),
    },
    {
      what: "a push that stores every object again",
      next: "stored",
      tips: (git) => [git.run("rev-parse", "main"), git.run("rev-parse", "side")],
      event: async (w, git) => void (await w.repo.receive(git.pack([git.run("rev-parse", "main")], "--delta-base-offset"), [{ name: "refs/heads/again", expect: null, to: git.run("rev-parse", "main") }])),
    },
    {
      what: "a push that resends a file's old version and stores a shorter one as a delta on it",
      next: "stored",
      tips: (git) => [git.run("rev-parse", "main"), git.run("rev-parse", "side")],
      event: async (w, git) => {
        const old = Array.from({ length: 3000 }, (_, k) => `old line ${k}\n`).join("");

        const thin = async (to: () => void) => {
          const from = git.run("rev-parse", "main");

          to();

          const tip = git.run("rev-parse", "main");

          assert.equal((await w.repo.receive(git.pack([tip, `^${from}`], "--thin", "--delta-base-offset"), [{ name: "refs/heads/main", expect: from, to: tip }])).unpack, "ok");
        };

        await thin(() => {
          git.write("f.txt", old);
          git.commit("old");
          git.write("f.txt", randomBytes(9000).toString("hex"));
          git.commit("other");
        });
        await thin(() => {
          git.write("f.txt", old);
          git.commit("back");
          git.write("f.txt", old.slice(0, -100));
          git.commit("on it");
        });
      },
    },
    {
      what: "a push one of whose two moves is refused",
      tips: (git) => [git.run("rev-parse", "main"), git.run("rev-parse", "side"), git.run("rev-parse", "x")],
      event: async (w, git) => {
        const main = git.run("rev-parse", "main");

        await oneMoveRefused(w, git, main, branchesOffMain(git, ["x", "y"]));
      },
    },
    {
      what: "a file-API commit the check refuses",
      tips: (git) => [git.run("rev-parse", "main"), git.run("rev-parse", "side")],
      event: (w) => assert.rejects(w.repo.commit({ expect: "any", changes: { ".gitmodules": BAD_MODULES }, message: "bad" })),
    },
  ];

  for (const { what, next = "walk", tips, event } of events) {
    it(`${what}: the next clone is ${next === "walk" ? "walked" : "the stored copy"}, and after gc the stored copy is exactly what the refs reach`, async () => {
      const git = new Git();
      const w = await watched();

      try {
        history(git, 6);
        git.run("checkout", "-q", "-b", "side", "main~3");
        git.write("side.bin", randomBytes(5000));
        git.commit("side");
        git.run("checkout", "-q", "main");
        assert.equal((await push(git, w.repo, ["main", "side"])).unpack, "ok");
        await event(w, git);

        const walked = (await cloned(w)).path;

        assert.ok("deleted" in (await w.repo.gc()));

        const n = reach(git, ...tips(git));

        assert.deepEqual({ walked, ...(await cloned(w)) }, { walked: next, path: "stored", objects: n, reachable: n });
      } finally {
        git.remove();
      }
    });
  }

  it("a pack gc deleted entries from is sent without them, each ofs distance across the gap and past a header it shortened rewritten, and git takes every delta as stored", async () => {
    const git = new Git();
    const w = await watched();

    try {
      const { tip, side, older, pack } = versionsAroundADeadBlob(git);

      assert.equal((await w.repo.receive(pack, [{ name: "refs/heads/main", expect: null, to: tip }, { name: "refs/heads/side", expect: null, to: side }])).unpack, "ok");
      await w.repo.updateRefs([{ name: "refs/heads/side", expect: side, to: null }]);
      assert.ok("deleted" in (await w.repo.gc()));

      const { pack: sent } = await fetchInto(w.repo, [tip]);

      assert.deepEqual({ path: w.paths.at(-1), objects: sent.readUInt32BE(8), bases: deltaBases(sent, older) }, { path: "stored", objects: reach(git, tip), bases: deltaBases(pack, older) });
    } finally {
      git.remove();
    }
  });

  it("a clean clone counts the index rows of a pack gc deleted entries from and of no other pack", async () => {
    const git = new Git();
    const counts: { id: number; rows: number | null }[][] = [];
    const sql = memorySql();
    const w = await watched(spied(sql, (q, rows) => void (q.startsWith("SELECT id, bytes, CASE") && counts.push(rows.map((r) => ({ id: Number(r.id), rows: r.rows === null ? null : Number(r.rows) }))))));

    try {
      const x = await thinnedByGc(w, git);

      const main = git.run("rev-parse", "main");

      git.run("checkout", "-q", "main");
      git.write("later.txt", "later\n");

      const later = git.commit("later");

      assert.equal((await w.repo.receive(git.pack([later, `^${main}`], "--delta-base-offset"), [{ name: "refs/heads/main", expect: main, to: later }])).unpack, "ok");

      const n = reach(git, later, x);

      assert.deepEqual({ clone: await cloned(w), counts, marked: (await sql.execute<{ pack: number }>("SELECT pack FROM thinned")).map((r) => r.pack) }, {
        clone: { path: "stored", objects: n, reachable: n }, counts: [[{ id: 1, rows: reach(git, x) }, { id: 2, rows: null }]], marked: [1],
      });
    } finally {
      git.remove();
    }
  });

  it("a store written before gc marked the packs it deleted entries from counts the rows of every pack it holds, so such a pack is still sent without them", async () => {
    const git = new Git();
    const w = await watched();

    try {
      const x = await thinnedByGc(w, git);

      await w.sql.execute("DROP TRIGGER located_thinned");
      await w.sql.execute("DROP TABLE thinned");
      await new Repository(w.sql).migrate();

      const n = reach(git, x);

      assert.deepEqual({ clone: await cloned(w), marked: (await w.sql.execute<{ pack: number }>("SELECT pack FROM thinned")).map((r) => r.pack) }, {
        clone: { path: "stored", objects: n, reachable: n }, marked: [1],
      });
    } finally {
      git.remove();
    }
  });

  it("a live pack whose index rows code that knows nothing of the mark deletes, as an older version's gc did, is counted by its rows when cloned", async () => {
    const git = new Git();
    const counts: { id: number; rows: number | null }[][] = [];
    const sql = memorySql();
    const w = await watched(spied(sql, (q, rows) => void (q.startsWith("SELECT id, bytes, CASE") && counts.push(rows.map((r) => ({ id: Number(r.id), rows: r.rows === null ? null : Number(r.rows) }))))));

    try {
      history(git, 6);

      const main = git.run("rev-parse", "main");
      const [x = "", y = ""] = branchesOffMain(git, ["x", "y"]);

      await w.repo.receive(git.pack(["main"], "--delta-base-offset"), [{ name: "refs/heads/main", expect: null, to: main }]);
      await oneMoveRefused(w, git, main, [x, y]);
      await sql.execute("DELETE FROM located WHERE pack = 2 AND hex(oid) IN (SELECT upper(oid) FROM quarantine) AND at NOT IN (SELECT base_at FROM located WHERE pack = 2 AND base_at IS NOT NULL)");
      await sql.execute("DELETE FROM quarantine");
      await sql.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('clean', '1')");

      const n = reach(git, main, x);

      assert.deepEqual({ clone: await cloned(w), counts, marked: (await sql.execute<{ pack: number }>("SELECT pack FROM thinned")).map((r) => r.pack) }, {
        clone: { path: "stored", objects: n, reachable: n }, counts: [[{ id: 1, rows: null }, { id: 2, rows: n - reach(git, main) }]], marked: [2],
      });
    } finally {
      git.remove();
    }
  });

  it("a file-API commit and a push that land while a clean clone streams change neither its count nor its bytes", async () => {
    const git = new Git();
    const w = await watched();

    try {
      history(git, 5);
      assert.equal((await push(git, w.repo, ["main"])).unpack, "ok");
      await w.repo.commit({ expect: "any", changes: { "before.txt": "before\n" }, message: "before the clone" });

      const refs = await w.repo.refs();
      const stream = await w.repo.send([...refs.values()], [], { ofs: true, thin: false });
      const parts: Buffer[] = [];

      for await (const c of stream.chunks) {
        if (!parts.length) {
          await w.repo.commit({ expect: "any", changes: { "during.txt": "during\n" }, message: "during the clone" });
          git.run("checkout", "-q", "-b", "other");
          git.write("other.txt", "other\n");
          assert.equal((await w.repo.receive(git.pack([git.commit("other"), "^main"], "--delta-base-offset"), [{ name: "refs/heads/other", expect: null, to: git.run("rev-parse", "other") }])).unpack, "ok");
        }

        parts.push(c);
      }

      const g = new Git();

      try {
        g.bytes(Buffer.concat(parts), "index-pack", "--strict", "--stdin");

        for (const [name, oid] of refs) g.run("update-ref", name, oid);

        g.run("fsck", "--full", "--strict", "--no-dangling");
        assert.deepEqual({ path: w.paths.at(-1), objects: stream.objects, reachable: g.run("rev-list", "--objects", "--all").split("\n").length },
          { path: "stored", objects: reach(git, "main") + 3, reachable: reach(git, "main") + 3 });
      } finally {
        g.remove();
      }
    } finally {
      git.remove();
    }
  });

  it("gc killed at each of its transactions, with a refused move's objects left in a live pack, never leaves a stored copy that sends them", async () => {
    const git = new Git();

    try {
      history(git, 4);

      const main = git.run("rev-parse", "main");
      const tips = branchesOffMain(git, ["x", "y"]);
      const n = reach(git, tips[0] ?? "");
      const outcomes: string[] = [];

      for (let kill = 1; ; kill++) {
        const { sql, arm } = killable();
        const w = await watched(sql);

        assert.equal((await push(git, w.repo, ["main"])).unpack, "ok");
        await oneMoveRefused(w, git, main, tips);
        arm(kill);

        const died = await w.repo.gc().then(() => false, () => true);

        arm(0);

        const c = await cloned(await watched(sql));

        assert.deepEqual({ objects: c.objects, reachable: c.reachable }, { objects: n, reachable: n }, `killed at transaction ${kill}`);
        outcomes.push(c.path ?? "");

        if (!died) break;
      }

      assert.deepEqual([outcomes[0], outcomes.at(-1), outcomes.lastIndexOf("walk") < outcomes.indexOf("stored")], ["walk", "stored", true]);
      assert.ok(outcomes.length > 3);
    } finally {
      git.remove();
    }
  });

  it("a push stopped before its refs leaves the repository clean, and a clone meanwhile sends nothing of it", async () => {
    const git = new Git();
    let pause = false;
    const held = Promise.withResolvers<void>();

    const w = await watched(memorySql(), { beforeRefUpdate: async () => {
      if (!pause) return;

      held.resolve();
      await new Promise<never>(() => {});
    } });

    try {
      history(git, 4);
      assert.equal((await push(git, w.repo, ["main"])).unpack, "ok");

      const n = reach(git, "main");

      history(git, 2, 4);
      pause = true;
      void push(git, w.repo, ["main=main"]);
      await held.promise;
      assert.deepEqual(await cloned(w), { path: "stored", objects: n, reachable: n });
    } finally {
      git.remove();
    }
  });

  it("a fork clones by its stored copy, and after a seal that keeps the default branch only, by the copy its gc left", async () => {
    const git = new Git();
    const w = await watched();

    try {
      history(git, 5);
      git.run("branch", "side", "main~1");
      git.run("checkout", "-q", "side");
      git.write("side.txt", "side\n");
      git.commit("side");
      assert.equal((await push(git, w.repo, ["main", "side"])).unpack, "ok");

      const fork = await watched(await forkSql(w.sql));
      const both = reach(git, "main", "side");

      assert.deepEqual(await cloned(fork), { path: "stored", objects: both, reachable: both });
      await fork.repo.seal({ readOnly: false, defaultBranchOnly: true });

      const main = reach(git, "main");

      assert.deepEqual(await cloned(fork), { path: "stored", objects: main, reachable: main });
    } finally {
      git.remove();
    }
  });

  it("a stored clone admits its pack inventory before reading its rows", async () => {
    const git = new Git();
    const w = await watched();
    let read = false;

    try {
      history(git, 2);
      assert.equal((await push(git, w.repo, ["main"])).unpack, "ok");

      const d = dbOf(spied(w.sql, (q) => (read ||= q.includes("FROM packs WHERE state = 'live' ORDER BY id"))), meterOf({ items: 0 }));

      await assert.rejects(d.storedCopy([git.run("rev-parse", "main")]), LimitError);
      assert.equal(read, false);
    } finally {
      git.remove();
    }
  });

  it("a stored clone is charged an item for each gap gc left in a pack it splices: 3 gaps take it from 3 items to 6, and 5 are refused", async () => {
    const git = new Git();
    const w = await watched();

    try {
      history(git, 5);
      git.run("branch", "side", "main~1");
      git.run("checkout", "-q", "side");
      git.write("side.txt", "side\n");
      git.commit("side");
      assert.equal((await push(git, w.repo, ["main", "side"])).unpack, "ok");

      const fork = await watched(await forkSql(w.sql));

      await fork.repo.seal({ readOnly: false, defaultBranchOnly: true });

      const [gaps] = await fork.sql.execute<{ n: number }>(`SELECT count(*) AS n FROM (SELECT at, lag(at + len, 1, 12) OVER (PARTITION BY pack ORDER BY at) AS last FROM located) WHERE at <> last`);

      const clone = async (items: number) => {
        const meter = new Meter({ bytes: Infinity, items, reach: Infinity });
        const pack = await fork.repo.send([...new Set((await fork.repo.refs()).values())], [], { ofs: true, thin: false }, meter);

        for await (const _ of pack.chunks);

        return 1000 - meter.left("items");
      };

      assert.deepEqual({ gaps: gaps?.n, used: await clone(1000), path: fork.paths.at(-1) }, { gaps: 3, used: 6, path: "stored" });
      await assert.rejects(clone(5), LimitError);
    } finally {
      git.remove();
    }
  });

  it("a fetch that wants fewer than every ref's tip, or a client without ofs-delta, walks and sends what it wants", async () => {
    const git = new Git();
    const w = await watched();

    try {
      history(git, 4);
      git.run("branch", "side", "main~2");
      assert.equal((await push(git, w.repo, ["main", "side"])).unpack, "ok");

      const side = git.run("rev-parse", "side");
      const one = await fetchInto(w.repo, [side]);
      const paths = [w.paths.at(-1)];
      const plain = await w.repo.send([git.run("rev-parse", "main"), side], [], { ofs: false, thin: false });

      for await (const c of plain.chunks) void c;

      assert.deepEqual({ objects: one.objects, paths: [...paths, w.paths.at(-1)] }, { objects: reach(git, side), paths: ["walk", "walk"] });
    } finally {
      git.remove();
    }
  });
});
