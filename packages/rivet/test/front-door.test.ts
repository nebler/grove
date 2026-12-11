import assert from "node:assert/strict";
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import { RivetError } from "rivetkit";
import { listenFrontDoor } from "../src/front-door.js";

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

it("a front door sends a git request to its repository actor through the gateway, and stops listening when closed", async () => {
  const seen: string[] = [];

  const gateway = createServer((req, res) => {
    seen.push(req.url ?? "");
    res.end("refs");
  });

  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");

  const door = await listenFrontDoor({ url: `http://127.0.0.1:${portOf(gateway)}`, namespace: "ns", token: "secret" }, async (ns, repo) => `${ns}:${repo}`, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${portOf(door)}`;

  try {
    const res = await fetch(`${base}/demo/hello.git/info/refs?service=git-upload-pack`, { signal: AbortSignal.timeout(2000) });

    assert.deepEqual([res.status, await res.text()], [200, "refs"]);
    assert.deepEqual(seen, ["/gateway/demo%3Ahello/request/info/refs?rvt-namespace=ns&rvt-token=secret&service=git-upload-pack"]);
  } finally {
    await closed(door);
    await closed(gateway);
  }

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
