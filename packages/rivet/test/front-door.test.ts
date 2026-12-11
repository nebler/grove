import assert from "node:assert/strict";
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import { RivetError } from "rivetkit";
import { type RouteRepo, listenFrontDoor } from "../src/front-door.js";

const portOf = (server: Server) => {
  // SAFETY: the server listens on a TCP port, which returns an AddressInfo.
  const address = server.address() as AddressInfo;

  return address.port;
};

const noActor = async () => {
  throw new Error("no actor is looked up here");
};

async function closed(server: Server) {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}

it("a front door whose port is taken rejects its start with the bind error", async () => {
  const taken = createServer();

  taken.listen(0, "127.0.0.1");
  await once(taken, "listening");

  try {
    await assert.rejects(listenFrontDoor({ url: "http://127.0.0.1:1", namespace: "default", token: "t" }, noActor, portOf(taken), "127.0.0.1"), { code: "EADDRINUSE" });
  } finally {
    await closed(taken);
  }
});

interface Seen {
  url: string;
  access: string | undefined;
  authorization: string | undefined;
}

async function withFrontDoor(route: RouteRepo, run: (base: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = [];

  const gateway = createServer((req, res) => {
    seen.push({ url: req.url ?? "", access: req.headers["x-grove-access"]?.toString(), authorization: req.headers["x-grove-authorization"]?.toString() });
    res.end("refs");
  });

  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");

  const door = await listenFrontDoor({ url: `http://127.0.0.1:${portOf(gateway)}`, namespace: "ns", token: "secret" }, route, 0, "127.0.0.1");

  const base = `http://127.0.0.1:${portOf(door)}`;

  try {
    await run(base, seen);
  } finally {
    await closed(door);
    await closed(gateway);
  }

  return base;
}

it("a front door sends a git request to its repository actor by key through the gateway with the access its token has, and stops listening when closed", async () => {
  const asked: [string, string, string | null][] = [];

  const route: RouteRepo = async (ns, repo, token) => {
    asked.push([ns, repo, token]);

    return { id: "0a1b", access: "read" };
  };

  const base = await withFrontDoor(route, async (door, seen) => {
    const res = await fetch(`${door}/demo/hello.git/info/refs?service=git-upload-pack&rvt-key=other`, {
      headers: { authorization: "Bearer art_v1_abc" }, signal: AbortSignal.timeout(2000),
    });

    assert.deepEqual([res.status, await res.text()], [200, "refs"]);
    assert.deepEqual(asked, [["demo", "hello", "art_v1_abc"]]);

    assert.deepEqual(seen, [{
      url: "/gateway/repo/request/info/refs?rvt-namespace=ns&rvt-method=get&rvt-key=demo%2C0a1b&rvt-token=secret&service=git-upload-pack",
      access: "read",
      authorization: undefined,
    }]);
  });

  await assert.rejects(fetch(`${base}/x`, { signal: AbortSignal.timeout(2000) }), TypeError);
});

it("a front door answers a failed lookup by its code: 404 where the namespace's actor or the repository is not there, 400 for a name git can't have, 409 for a repository being made, 502 for anything else", async (t) => {
  t.mock.method(console, "error", () => {});

  const failures = new Map<string, Error>([
    ["ghost", new RivetError("actor", "not_found", "Actor not found: namespace")],
    ["absent", new RivetError("user", "NOT_FOUND", "repo absent not found")],
    ["bad", new RivetError("user", "INVALID_REPO_NAME", "invalid repo name: bad")],
    ["making", new RivetError("user", "CREATE_IN_PROGRESS", "repo making is being created")],
    ["forking", new RivetError("user", "FORK_IN_PROGRESS", "repo forking is being forked")],
    ["broken", new RivetError("user", "INTERNAL_ERROR", "internal error")],
    ["busy", new RivetError("user", "UPSTREAM_UNAVAILABLE", "server busy, try again")],
    ["down", new Error("connect ECONNREFUSED 127.0.0.1:6420")],
  ]);

  const lookup = async (_: string, repo: string) => {
    throw failures.get(repo) ?? new Error(`no failure for ${repo}`);
  };

  const door = await listenFrontDoor({ url: "http://127.0.0.1:1", namespace: "ns", token: "secret" }, lookup, 0, "127.0.0.1");
  const answers: [string, number, string][] = [];

  try {
    for (const repo of failures.keys()) {
      const res = await fetch(`http://127.0.0.1:${portOf(door)}/demo/${repo}.git/info/refs?service=git-upload-pack`, { signal: AbortSignal.timeout(2000) });

      answers.push([repo, res.status, await res.text()]);
    }
  } finally {
    await closed(door);
  }

  assert.deepEqual(answers, [
    ["ghost", 404, "repository not found\n"],
    ["absent", 404, "repository not found\n"],
    ["bad", 400, "invalid repo name: bad\n"],
    ["making", 409, "repo making is being created\n"],
    ["forking", 409, "repo forking is being forked\n"],
    ["broken", 502, "upstream failed\n"],
    ["busy", 502, "upstream failed\n"],
    ["down", 502, "upstream failed\n"],
  ]);
});

it("a front door takes a Basic password as the token, and sends no access of a client's own claiming when the token has none", async () => {
  const asked: (string | null)[] = [];

  const route: RouteRepo = async (_ns, _repo, token) => {
    asked.push(token);

    return { id: "0a1b", access: null };
  };

  await withFrontDoor(route, async (door, seen) => {
    const url = `${door}/demo/hello.git/git-receive-pack`;
    const basic = `Basic ${Buffer.from("x:art_v1_abc").toString("base64")}`;

    await fetch(url, { method: "POST", headers: { authorization: basic, "x-grove-access": "write" }, signal: AbortSignal.timeout(2000) });
    await fetch(url, { method: "POST", headers: { "x-grove-access": "write" }, signal: AbortSignal.timeout(2000) });

    assert.deepEqual(asked, ["art_v1_abc", null]);
    assert.deepEqual(seen.map((s) => s.access), [undefined, undefined]);
  });
});

const V2_ADVERTISEMENT = "001e# service=git-upload-pack\n0000000eversion 2\n0014agent=grove/0.1\n0013ls-refs=unborn\n000afetch\n0017object-format=sha1\n0000";

it("a front door answers a reader's protocol 2 capability request itself, and sends every other advertisement to the actor", async () => {
  const route: RouteRepo = async (_ns, _repo, token) => ({ id: "0a1b", access: token === null ? null : "read" });

  await withFrontDoor(route, async (door, seen) => {
    const get = (service: string, headers: Record<string, string>) => fetch(`${door}/demo/hello.git/info/refs?service=${service}`, { headers, signal: AbortSignal.timeout(2000) });
    const reader = { authorization: "Bearer art_v1_abc", "git-protocol": "version=2" };
    const answered = await get("git-upload-pack", reader);

    assert.deepEqual(
      [answered.status, answered.headers.get("content-type"), answered.headers.get("cache-control"), await answered.text()],
      [200, "application/x-git-upload-pack-advertisement", "no-cache", V2_ADVERTISEMENT],
    );
    assert.deepEqual(seen, []);

    assert.equal(await (await get("git-upload-pack", { "git-protocol": "version=2" })).text(), "refs");
    assert.equal(await (await get("git-upload-pack", { authorization: "Bearer art_v1_abc" })).text(), "refs");
    assert.equal(await (await get("git-receive-pack", reader)).text(), "refs");
    assert.equal(seen.length, 3);
  });
});

it("a front door answers a host error whose message says not found with 502, not 404, and RivetKit's actor not found with 404", async (t) => {
  t.mock.method(console, "error", () => {});

  const failures = new Map<string, Error>([
    ["socket", new Error("socket not found")],
    ["coded", new RivetError("guard", "service_unavailable", "upstream not found")],
    ["ghost", new RivetError("actor", "not_found", "Actor not found: namespace")],
  ]);

  const lookup = async (_: string, repo: string) => {
    throw failures.get(repo) ?? new Error(`no failure for ${repo}`);
  };

  const door = await listenFrontDoor({ url: "http://127.0.0.1:1", namespace: "ns", token: "secret" }, lookup, 0, "127.0.0.1");
  const answers: [string, number][] = [];

  try {
    for (const repo of failures.keys()) answers.push([repo, (await fetch(`http://127.0.0.1:${portOf(door)}/demo/${repo}.git/info/refs?service=git-upload-pack`, { signal: AbortSignal.timeout(2000) })).status]);
  } finally {
    await closed(door);
  }

  assert.deepEqual(answers, [["socket", 502], ["coded", 502], ["ghost", 404]]);
});

it("a front door sends a workspace's fetch to the workspace actor by its key with the request's token alone, and refuses a push itself", async () => {
  const seen: { url: string; token: string | undefined }[] = [];

  const gateway = createServer((req, res) => {
    seen.push({ url: req.url ?? "", token: req.headers["x-grove-token"]?.toString() });
    res.end("refs");
  });

  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");

  const door = await listenFrontDoor({ url: `http://127.0.0.1:${portOf(gateway)}`, namespace: "ns", token: "secret" }, noActor, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${portOf(door)}/_workspace`;
  const basic = `Basic ${Buffer.from("x:tok").toString("base64")}`;

  const ask = async (path: string, method: string, headers: Record<string, string>) => {
    const res = await fetch(`${base}${path}`, { method, headers, signal: AbortSignal.timeout(2000) });

    return [res.status, await res.text()];
  };

  try {
    assert.deepEqual({
      advertised: await ask(`/${encodeURIComponent("a,b c")}.git/info/refs?service=git-upload-pack&rvt-key=other`, "GET", { authorization: basic }),
      fetched: await ask("/ws.git/git-upload-pack", "POST", { authorization: "Bearer tok", "x-grove-token": "claimed" }),
      claimed: await ask("/ws.git/git-upload-pack", "POST", { "x-grove-token": "claimed" }),
      receiveAdvertised: await ask("/ws.git/info/refs?service=git-receive-pack", "GET", { authorization: basic }),
      pushed: await ask("/ws.git/git-receive-pack", "POST", { authorization: basic }),
      badName: await ask("/%E0.git/info/refs?service=git-upload-pack", "GET", { authorization: basic }),
      seen,
    }, {
      advertised: [200, "refs"],
      fetched: [200, "refs"],
      claimed: [200, "refs"],
      receiveAdvertised: [403, "a workspace's git URL is read-only\n"],
      pushed: [403, "a workspace's git URL is read-only\n"],
      badName: [404, "not found\n"],
      seen: [
        { url: "/gateway/workspace/request/info/refs?rvt-namespace=ns&rvt-method=get&rvt-key=a%5C%2Cb+c&rvt-token=secret&service=git-upload-pack", token: "tok" },
        { url: "/gateway/workspace/request/git-upload-pack?rvt-namespace=ns&rvt-method=get&rvt-key=ws&rvt-token=secret", token: "tok" },
        { url: "/gateway/workspace/request/git-upload-pack?rvt-namespace=ns&rvt-method=get&rvt-key=ws&rvt-token=secret", token: undefined },
      ],
    });
  } finally {
    await closed(door);
    await closed(gateway);
  }
});

it("a workspace-only front door leaves repository routes unserved", async () => {
  const server = await listenFrontDoor({ url: "http://127.0.0.1:1", namespace: "default", token: "default" }, null, 0, "127.0.0.1");

  try {
    const res = await fetch(`http://127.0.0.1:${portOf(server)}/owner/repo.git/info/refs?service=git-upload-pack`);

    assert.deepEqual([res.status, await res.text()], [404, "not found\n"]);
  } finally {
    await closed(server);
  }
});
