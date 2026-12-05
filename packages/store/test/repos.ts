import assert from "node:assert/strict";
import { gateOf } from "../src/sql.js";
import { randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Db } from "../src/db.js";
import { gitHttp } from "../src/git-http.js";
import { type Allowance, Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import type { ObjectType } from "../src/format/objects.js";
import type { Hooks } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { ObjectBatch } from "../src/storage.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

export const meterOf = (over: Partial<Allowance> = {}) => new Meter({ bytes: Infinity, items: Infinity, reach: Infinity, ...over });

export const dbOf = (sql: Sql, meter = meterOf()) => new Db(gateOf(sql), meter);

export const stored = (sql: Sql, type: ObjectType, data: Uint8Array) => dbOf(sql).transaction(async (tx) => {
  const batch = new ObjectBatch(tx);
  const oid = await batch.put(type, data);

  await batch.flush();

  return oid;
});

export const text = (b: Uint8Array | null) => (b === null ? null : Buffer.from(b).toString("utf8"));
export const author = { name: "agent", email: "agent@grove" };

export async function newRepo(sql: Sql = memorySql(), hooks: Hooks = {}): Promise<Repository> {
  const repo = new Repository(sql, { hooks, limits: { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

  await repo.init({ defaultBranch: "main" });

  return repo;
}

export function source(): Git {
  const git = new Git();

  git.write("README.md", "hello\n");
  git.write("a/b/deep.txt", "deep\n");
  git.commit("first");
  git.write("README.md", "hello again\n");
  git.commit("second");
  git.run("branch", "feature");
  git.run("tag", "-a", "v1", "-m", "tag");

  return git;
}

export async function push(git: Git, repo: Repository, refs: string[]) {
  const pairs = refs.map((r) => {
    const [name = r, rev = r] = r.split("=");

    return { name: name.startsWith("refs/") ? name : `refs/heads/${name}`, rev };
  });

  const pack = git.pack(pairs.map((p) => p.rev), "--delta-base-offset");

  return repo.receive(pack, pairs.map((p) => ({ name: p.name, expect: null, to: git.run("rev-parse", p.rev) })));
}

export async function fetchInto(repo: Repository, want: string[], common: string[] = [], thin = false): Promise<{ objects: number; pack: Buffer }> {
  const stream = await repo.send(want, common, { ofs: true, thin });
  const parts: Buffer[] = [];

  for await (const c of stream.chunks) parts.push(c);

  return { objects: stream.objects, pack: Buffer.concat(parts) };
}


export function editedVersions(git: Git, file: string, count: number) {
  for (let i = 0; i < count; i++) {
    const text = Array.from({ length: 3000 + 40 * i }, (_, k) => `line ${k} of a file whose lines are edited one at a time`);

    for (let j = 0; j <= i; j++) text[j * 250] = `edited in version ${j}`;

    git.write(file, `${text.join("\n")}\n`);
    git.commit(`c${i}`);
  }
}

export async function readsAsGitDoes(repo: Repository, git: Git, file: string, commits: number) {
  for (let k = 0; k < commits; k++) {
    const commit = git.run("rev-parse", `main~${k}`);

    assert.deepEqual(await repo.read(commit, file), git.bytes(Buffer.alloc(0), "show", `${commit}:${file}`), `main~${k}`);
  }
}

export async function served(repo: Repository): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];

    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const headers = new Headers();

      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);

      const init: RequestInit = req.method === "POST" ? { method: "POST", headers, body: Buffer.concat(parts) } : { method: req.method ?? "GET", headers };

      void gitHttp(repo, new Request(`http://localhost${req.url ?? "/"}`, init), { read: true, write: true }).then(async ({ response }) => {
        res.writeHead(response.status, Object.fromEntries(response.headers));

        if (response.body) for await (const chunk of response.body) res.write(chunk);

        res.end();
      });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  // SAFETY: a TCP server's address is an AddressInfo once it listens.
  const { port } = server.address() as AddressInfo;

  return { url: `http://127.0.0.1:${port}/ns/repo.git`, server };
}

export async function clonesWhole(repo: Repository, tip: string) {
  const { url, server } = await served(repo);
  const clone = new Git();

  try {
    await clone.runAsync("clone", "-q", "--bare", url, `${clone.dir}/c.git`);
    await clone.runAsync("-C", `${clone.dir}/c.git`, "fsck", "--full", "--strict", "--no-dangling");
    assert.equal(await clone.runAsync("-C", `${clone.dir}/c.git`, "rev-parse", "main"), tip);
  } finally {
    clone.remove();
    await new Promise((r) => server.close(r));
  }
}

export async function storedPack(sql: Sql, pack: number): Promise<Buffer> {
  const rows = await sql.execute<{ hex: string }>("SELECT hex(z) AS hex FROM pack_chunks WHERE pack = ? ORDER BY seq", pack);

  return Buffer.from(rows.map((r) => r.hex).join(""), "hex");
}

export async function livePacks(sql: Sql): Promise<number[]> {
  return (await sql.execute<{ id: number }>("SELECT id FROM packs WHERE state = 'live' ORDER BY id")).map((r) => r.id);
}

export async function clonedAsGitHas(repo: Repository, git: Git): Promise<void> {
  const refs = await repo.refs();

  if (refs.size === 0) return assert.equal(git.run("for-each-ref"), "");

  const reached = git.run("rev-list", "--objects", ...new Set(refs.values())).split("\n").map((l) => l.slice(0, 40)).sort();

  const { pack } = await fetchInto(repo, [...new Set(refs.values())]);
  const clone = new Git();

  try {
    clone.bytes(pack, "index-pack", "--strict", "--stdin");

    clone.bytes(Buffer.from([...refs].map(([name, oid]) => `update ${name} ${oid}\n`).join("")), "update-ref", "--stdin");
    clone.run("fsck", "--full", "--strict", "--no-dangling");
    assert.deepEqual(clone.run("cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n").sort(), reached);
  } finally {
    clone.remove();
  }
}

export async function sideBy(git: Git, repo: Repository, sideBytes: number) {
  git.write("main.bin", randomBytes(10_000));
  const main = git.commit("main");

  git.run("checkout", "-q", "-b", "side");
  git.write("side.bin", randomBytes(sideBytes));
  const side = git.commit("side");

  git.run("checkout", "-q", "main");

  const had = (await repo.refs()).get("refs/heads/main") ?? null;

  const pushed = await repo.receive(git.pack(had === null ? [main, side] : [main, side, `^${had}`], "--delta-base-offset", "--thin"), [
    { name: "refs/heads/main", expect: had, to: main },
    { name: "refs/heads/side", expect: null, to: side },
  ]);

  assert.deepEqual(pushed.results.map((r) => r.ok), [true, true]);

  return side;
}

export async function dropSide(git: Git, repo: Repository, side: string) {
  await repo.updateRefs([{ name: "refs/heads/side", expect: side, to: null }]);
  git.run("branch", "-q", "-D", "side");
}

export async function smallPushes(git: Git, repo: Repository, count: number) {
  const commits = Array.from({ length: count }, (_, i) => `commit refs/heads/main\ncommitter t <t@t> ${i} +0000\ndata 2\nc\nM 644 inline f${i % 7}\ndata ${String(i).length + 1}\n${i}\n`);

  git.bytes(Buffer.from(commits.join("")), "fast-import", "--quiet");

  const tips = git.run("rev-list", "--reverse", "main").split("\n");
  let had: string | null = null;

  for (const tip of tips) {
    await repo.receive(git.pack(had === null ? [tip] : [tip, `^${had}`], "--delta-base-offset", "--thin"), [{ name: "refs/heads/main", expect: had, to: tip }]);
    had = tip;
  }
}

export async function copiedIntoGit(repo: Repository): Promise<Git> {
  const refs = await repo.refs();
  const { pack } = await fetchInto(repo, [...new Set(refs.values())]);
  const git = new Git();

  git.bytes(pack, "index-pack", "--strict", "--stdin");
  git.bytes(Buffer.from([...refs].map(([name, oid]) => `update ${name} ${oid}\n`).join("")), "update-ref", "--stdin");

  return git;
}
