import assert from "node:assert/strict";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Db } from "../src/db.js";
import { gitHttp } from "../src/git-http.js";
import { type Allowance, Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import type { ObjectType } from "../src/format/objects.js";
import type { Hooks } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { putObject } from "../src/storage.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

export const meterOf = (over: Partial<Allowance> = {}) => new Meter({ bytes: Infinity, items: Infinity, reach: Infinity, ...over });

export const dbOf = (sql: Sql, meter = meterOf()) => new Db(sql, meter);

export const stored = (sql: Sql, type: ObjectType, data: Uint8Array) => dbOf(sql).transaction((tx) => putObject(tx, type, data));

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
