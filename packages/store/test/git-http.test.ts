// gitHttp with the real git CLI as its client: a local HTTP server in front of one Repository.
import assert from "node:assert/strict";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { type Access, type GitHttpResult, gitHttp } from "../src/git-http.js";
import { Repository } from "../src/repository.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

// The token says what the caller may do; any other token, or none, is no access.
const TOKENS = new Map<string, Access>([["w", { read: true, write: true }], ["r", { read: true, write: false }]]);

function accessOf(req: IncomingMessage): Access {
  const basic = req.headers.authorization?.replace(/^Basic /, "") ?? "";
  const token = Buffer.from(basic, "base64").toString().split(":")[1] ?? "";

  return TOKENS.get(token) ?? { read: false, write: false };
}

async function requestOf(req: IncomingMessage, origin: string): Promise<Request> {
  const parts: Buffer[] = [];

  for await (const chunk of req) parts.push(Buffer.from(chunk));

  const headers = new Headers();

  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);

  const method = req.method ?? "GET";
  const init: RequestInit = { method, headers };

  if (method === "POST") init.body = Buffer.concat(parts);

  return new Request(`${origin}${req.url ?? "/"}`, init);
}

async function answer(res: ServerResponse, { response }: GitHttpResult) {
  res.writeHead(response.status, Object.fromEntries(response.headers));

  if (response.body) for await (const chunk of response.body) res.write(chunk);

  res.end();
}

describe("gitHttp, with git as the client", () => {
  let server: Server;
  let repo: Repository;
  let url: (token: string) => string;
  let work: Git;
  const pushes: GitHttpResult["push"][] = [];

  before(async () => {
    repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 1000, maxFileBytes: 256 << 10 } });
    await repo.init({ defaultBranch: "main" });
    server = createServer((req, res) => {
      const origin = `http://${req.headers.host ?? "localhost"}`;

      void requestOf(req, origin)
        .then((r) => gitHttp(repo, r, accessOf(req)))
        .then((result) => {
          if (result.push) pushes.push(result.push);

          return answer(res, result);
        });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

    // SAFETY: a TCP server's address is an AddressInfo once it listens.
    const { port } = server.address() as AddressInfo;

    url = (token) => `http://x:${token}@127.0.0.1:${port}/ns/repo.git`;
    work = new Git();
  });

  after(async () => {
    work.remove();
    await new Promise((r) => server.close(r));
  });

  it("takes a push, and reports what moved", async () => {
    work.write("README.md", "hello\n");
    work.commit("first");
    work.run("tag", "-a", "v1", "-m", "tag");
    await work.runAsync("push", "-q", url("w"), "main", "--tags");

    assert.deepEqual(pushes.at(-1)?.moved.map((m) => m.name), ["refs/heads/main", "refs/tags/v1"]);
    assert.equal(Buffer.from((await repo.read("main", "README.md")) ?? []).toString(), "hello\n");
  });

  it("clones over protocol v2 and v0, and the clones pass fsck", async () => {
    for (const version of ["2", "0"]) {
      const clone = new Git();

      try {
        await clone.runAsync("-c", `protocol.version=${version}`, "fetch", "-q", url("r"), "main:refs/remotes/origin/main", "--tags");
        clone.run("fsck", "--full", "--strict");
        assert.equal(clone.run("rev-parse", "origin/main"), work.run("rev-parse", "main"));
        assert.equal(clone.run("cat-file", "-t", "v1"), "tag");
      } finally {
        clone.remove();
      }
    }
  });

  it("fetches only what's new after negotiating", async () => {
    const clone = new Git();

    try {
      await clone.runAsync("fetch", "-q", url("r"), "main:refs/remotes/origin/main");
      work.write("README.md", "hello again\n");
      work.commit("second");
      await work.runAsync("push", "-q", url("w"), "main");
      await clone.runAsync("fetch", "-q", url("r"), "main:refs/remotes/origin/main");
      assert.equal(clone.run("rev-parse", "origin/main"), work.run("rev-parse", "main"));
      assert.equal((await repo.send([work.run("rev-parse", "main")], await repo.have([work.run("rev-parse", "main~1")]), { ofs: true, thin: true })).objects, 3);
    } finally {
      clone.remove();
    }
  });

  it("refuses: no token 401, a read token's push 403, a file over the limit with git's unpack error", async () => {
    await assert.rejects(work.runAsync("ls-remote", url("nope")), /401|Authentication failed/);
    work.write("x", "x");
    work.commit("x");
    await assert.rejects(work.runAsync("push", "-q", url("r"), "main"), /403/);
    work.write("big.bin", Buffer.alloc(300 << 10, 1));
    work.commit("big");
    await assert.rejects(work.runAsync("push", "-q", url("w"), "main"), /per file/);
    assert.equal(await repo.needsGc(), false);
  });

  it("refuses a read-only repository's push with 403", async () => {
    await repo.configure({ readOnly: true });

    try {
      await assert.rejects(work.runAsync("push", "-q", url("w"), "HEAD~1:refs/heads/other"), /403/);
    } finally {
      await repo.configure({ readOnly: false });
    }
  });
});
