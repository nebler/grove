import assert from "node:assert/strict";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Repository } from "grove-store";
import { Git, Meter, memorySql, stored } from "grove-store/testing";
import { DELIM, FLUSH, pkt, tooLargePush } from "grove-store/transport";
import { type Access, type GitHttpResult, byteView, gitHttp, uploadPack } from "../src/git-http.js";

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

it("reports fractional and large push limits in MiB", () => {
  assert.deepEqual([tooLargePush([], 512 << 10).unpack, tooLargePush([], 2 ** 31).unpack],
    ["push is over the limit of 0.5 MiB", "push is over the limit of 2048 MiB"]);
});

it("only a complete version option selects protocol v2", async () => {
  const repo = new Repository(memorySql());

  await repo.init({ defaultBranch: "main" });

  const advertised: boolean[] = [];

  for (const header of ["version=20", "xversion=2", "version=0:version=2:version=20"]) {
    const request = new Request("http://localhost/info/refs?service=git-upload-pack", { headers: { "git-protocol": header } });
    const { response } = await gitHttp(repo, request, { read: true, write: false });

    advertised.push((await response.text()).includes("000eversion 2\n"));
  }

  assert.deepEqual(advertised, [false, false, true]);
});

it("the response byte view shares the backing store and span of the buffer", () => {
  const body = Buffer.from("beforePAYLOADafter").subarray(6, 13);
  const view = byteView(body);

  assert.equal(view.buffer, body.buffer);
  assert.deepEqual([view.byteOffset, view.byteLength, Buffer.from(view).toString()], [body.byteOffset, 7, "PAYLOAD"]);
});

describe("gitHttp, with git as the client", () => {
  let server: Server;
  let repo: Repository;
  let url: (token: string) => string;
  let work: Git;
  const pushes: GitHttpResult["push"][] = [];

  before(async () => {
    repo = new Repository(memorySql(), { limits: { maxPushBytes: 1 << 20, maxObjects: 1000, maxFileBytes: 256 << 10, maxRefBytes: 4 << 10 } });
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

  it("ls-remote peels a tag and a tag of a tag to their commit, as git's own server does, over protocol v2 and v0", async () => {
    work.run("tag", "-a", "v1-of-v1", "-m", "a tag of a tag", "v1");
    await work.runAsync("push", "-q", url("w"), "--tags");

    const peeled = (out: string) => out.split("\n").filter((l) => l.endsWith("^{}")).sort();

    for (const version of [2, 0]) {
      assert.deepEqual(peeled(await work.runAsync("-c", `protocol.version=${version}`, "ls-remote", url("r"))), peeled(work.run("ls-remote", work.dir)), `protocol v${version}`);
    }

    assert.equal(peeled(work.run("ls-remote", work.dir)).length, 2);
  });

  it("peels many refs on a large tag by reading its header once", async () => {
    const git = new Git();

    try {
      git.write("file", "hello");
      git.commit("initial");
      git.write("tag-message", Buffer.alloc(8 << 20, 97));
      git.run("tag", "-a", "large", "-F", "tag-message");
      git.run("-c", "advice.nestedTag=false", "tag", "-a", "nested", "-m", "nested", "large");
      const nested = git.run("rev-parse", "nested");
      const peeled = git.run("rev-parse", "nested^{}");
      const refs = Array.from({ length: 600 }, (_, i) => ({ name: `refs/tags/large-${i}`, expect: null, to: nested }));
      const sql = memorySql();
      let tagQueries = 0;

      const measured = new Repository({
        execute: (query, ...params) => {
          if (query.includes("FROM objects")) tagQueries++;

          return sql.execute(query, ...params);
        },
        transaction: (fn) => sql.transaction(fn),
      });

      await measured.init({ defaultBranch: "main" });

      for (const tag of ["large", "nested"]) await stored(sql, "tag", git.bytes(Buffer.alloc(0), "cat-file", "tag", tag));

      await sql.execute("DELETE FROM quarantine");
      await sql.transaction(async (tx) => {
        for (const ref of refs) await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?)", ref.name, ref.to);
      });

      tagQueries = 0;
      const meter = new Meter({ bytes: 32 << 10, items: 1000, reach: 0 });
      const body = Buffer.concat([pkt("command=ls-refs\n"), DELIM, pkt("peel\n"), FLUSH]);
      const response = await uploadPack(measured, body, "main", true, meter);
      const expected = refs.sort((a, b) => a.name < b.name ? -1 : 1).map((r) => pkt(`${nested} ${r.name} peeled:${peeled}\n`));

      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([...expected, FLUSH]));
      assert.equal(tagQueries, 3, "one object query per depth, including the peeled target");
      assert.ok(meter.left("bytes") > 31 << 10);

      const candidates = [nested, ...Array.from({ length: 16 }, (_, i) => i.toString(16).padStart(40, "0"))];
      const small = new Meter({ bytes: 1024, items: 100, reach: 0 });

      tagQueries = 0;
      assert.deepEqual(await measured.peelMany(candidates, small), new Map([[nested, peeled]]));
      assert.equal(tagQueries, 4, "only the first batch needs a second query for its prefixes");
    } finally {
      git.remove();
    }
  });

  it("answers a body that isn't gzip with 400, for a fetch and a push", async () => {
    for (const service of ["git-upload-pack", "git-receive-pack"]) {
      const res = await fetch(`${url("w").replace("x:w@", "")}/${service}`, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from("x:w").toString("base64")}`, "content-encoding": "gzip", "content-type": `application/x-${service}-request` },
        body: "not gzip at all",
      });

      assert.equal(res.status, 400, service);
      assert.match(await res.text(), /isn't gzip/);
    }
  });

  it("answers a v2 request that names no command with 400 in every mode, as a command grove does not serve", async () => {
    const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
    const statuses: number[] = [];

    for (const body of [`${pkt("agent=git/2.50.1\n")}0000`, `${pkt("command=bogus\n")}0000`]) {
      const res = await fetch(`${url("w").replace("x:w@", "")}/git-upload-pack`, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from("x:w").toString("base64")}`, "git-protocol": "version=2", "content-type": "application/x-git-upload-pack-request" },
        body,
      });

      statuses.push(res.status);
      await res.arrayBuffer();
    }

    assert.deepEqual(statuses, [400, 400]);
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

  it("refuses a push over the limit by naming its refs, gzipped or not", async () => {
    const line = `${"0".repeat(40)} ${"1".repeat(40)} refs/heads/big\0report-status\n`;
    const body = Buffer.concat([Buffer.from((line.length + 4).toString(16).padStart(4, "0") + line + "0000"), randomBytes(2 << 20)]);

    const push = (bytes: Buffer, headers: Record<string, string>) =>
      gitHttp(repo, new Request("http://x/ns/repo.git/git-receive-pack", { method: "POST", body: new Uint8Array(bytes), headers }), { read: true, write: true });

    const said = async (r: GitHttpResult) => [r.response.status, Buffer.from(await r.response.arrayBuffer()).toString()];

    const plain = await said(await push(body, {}));
    const zipped = await said(await push(gzipSync(body), { "content-encoding": "GZIP" }));
    const bomb = await said(await push(gzipSync(Buffer.concat([body.subarray(0, line.length + 8), Buffer.alloc(4 << 20)])), { "content-encoding": "gzip" }));

    assert.equal(plain[0], 200);
    assert.match(String(plain[1]), /unpack push is over the limit of 1 MiB\n[0-9a-f]{4}ng refs\/heads\/big push is over the limit of 1 MiB\n/);
    assert.deepEqual(zipped, plain);
    assert.deepEqual(bomb, plain);
  });

  it("reports a long ref's refusal to a real git client", async () => {
    const git = new Git("reftable");

    const fake = new class extends Repository {
      override async receive(_pack: Buffer, moves: Parameters<Repository["receive"]>[1]) {
        return {
          unpack: "ok",
          results: moves.map(({ name }) => ({ name, ok: false as const, reason: "ref denied " + "é".repeat(100) })),
          moved: [],
        };
      }
    }(memorySql());

    const front = createServer((req, res) => {
      void requestOf(req, `http://${req.headers.host}`)
        .then((request) => gitHttp(fake, request, { read: true, write: true }))
        .then((result) => answer(res, result))
        .catch(() => res.writeHead(500).end());
    });

    try {
      git.commit("root");
      await fake.init({ defaultBranch: "main" });
      await new Promise<void>((listen) => front.listen(0, "127.0.0.1", listen));

      // SAFETY: the server listens on a TCP port.
      const { port } = front.address() as AddressInfo;
      const long = "refs/heads/" + "x".repeat(65_395);

      const output = await git.runAsync("push", `http://127.0.0.1:${port}/repo.git`, "HEAD:refs/heads/first", `HEAD:${long}`)
        .then(() => "", (e: Error) => e.message.split("\n").slice(1).join("\n"));

      assert.equal(output.split("\n").filter((line) => line.includes("(ref denied ")).length, 2, output.slice(-250));
      assert.equal(output.includes("remote failed to report status"), false);
    } finally {
      await new Promise((closed) => front.close(closed));
      git.remove();
    }
  });

  it("fits a refused ref and reason in a single well-formed report pkt-line", async () => {
    const fake = new class extends Repository {
      override async receive(_pack: Buffer, moves: Parameters<Repository["receive"]>[1]) {
        return {
          unpack: "refused\r\npack",
          results: moves.map(({ name }) => ({ name, ok: false as const, reason: "bad\r\n" + "é".repeat(100) })),
          moved: [],
        };
      }
    }(memorySql());

    await fake.init({ defaultBranch: "main" });

    const name = "refs/heads/" + "x".repeat(65_421) + "\r\nend";

    const command = Buffer.from(`fff3${"0".repeat(40)} ${"1".repeat(40)} ${name}`);

    const request = new Request("http://x/ns/repo.git/git-receive-pack", {
      method: "POST", body: new Uint8Array(Buffer.concat([command, pkt(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/line\r\nbreak`), FLUSH])),
    });

    const { response } = await gitHttp(fake, request, { read: true, write: true });
    const body = Buffer.from(await response.arrayBuffer());
    const unpackEnd = Number.parseInt(body.toString("ascii", 0, 4), 16);
    const statusEnd = unpackEnd + Number.parseInt(body.toString("ascii", unpackEnd, unpackEnd + 4), 16);

    assert.equal(response.status, 200);
    assert.equal(body.toString("utf8", 4, unpackEnd), "unpack refused  pack\n");
    const safeName = name.replace(/[\r\n]/g, "?");

    assert.equal(body.toString("utf8", unpackEnd + 4, statusEnd), `ng ${safeName} bad  ${"é".repeat(34)}\n`);
    const lastEnd = statusEnd + Number.parseInt(body.toString("ascii", statusEnd, statusEnd + 4), 16);

    assert.equal(body.toString("utf8", statusEnd + 4, lastEnd), `ng refs/heads/line??break bad  ${"é".repeat(100)}\n`);
    assert.deepEqual(body.subarray(lastEnd), FLUSH);
  });

  it("refuses a read-only repository's push with 403", async () => {
    await repo.seal({ readOnly: true, defaultBranchOnly: false });

    try {
      await assert.rejects(work.runAsync("push", "-q", url("w"), "HEAD~1:refs/heads/other"), /403/);
    } finally {
      await repo.seal({ readOnly: false, defaultBranchOnly: false });
    }
  });
});

it("a commit that renames a directory and changes a file in it: git fetches it, the clone passes fsck, and the pack holds the objects git's own sparse pack holds, the unchanged file among them", async () => {
  const repo = new Repository(memorySql());
  const server = createServer((req, res) => void requestOf(req, "http://localhost").then((r) => gitHttp(repo, r, { read: true, write: true })).then((result) => answer(res, result)));
  const [work, clone] = [new Git(), new Git()];

  await repo.init({ defaultBranch: "main" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  // SAFETY: a TCP server's address is an AddressInfo once it listens.
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ns/repo.git`;

  try {
    work.write("before/same.txt", "same\n");
    work.write("before/changed.txt", "old\n");
    work.commit("a directory");
    await work.runAsync("push", "-q", url, "main");
    await clone.runAsync("fetch", "-q", url, "main:refs/remotes/origin/main");
    work.run("mv", "before", "after");
    work.write("after/changed.txt", "new\n");
    work.commit("renamed and changed");
    await work.runAsync("push", "-q", url, "main");
    await clone.runAsync("fetch", "-q", url, "main:refs/remotes/origin/main");
    clone.run("fsck", "--full", "--strict");

    const [tip, had] = [work.run("rev-parse", "main"), work.run("rev-parse", "main~1")];
    const gitsPack = work.bytes(Buffer.from(`${tip}\n^${had}\n`), "pack-objects", "--revs", "--sparse", "--stdout", "-q");
    const sent = await repo.send([tip], await repo.have([had]), { ofs: true, thin: true });

    await sent.chunks.return(undefined);
    assert.deepEqual(
      { tip: clone.run("rev-parse", "origin/main"), files: clone.run("ls-tree", "-r", "--name-only", "origin/main").split("\n"), sent: sent.objects, git: gitsPack.readUInt32BE(8) },
      { tip, files: ["after/changed.txt", "after/same.txt"], sent: 5, git: 5 },
    );
  } finally {
    work.remove();
    clone.remove();
    await new Promise((r) => server.close(r));
  }
});
