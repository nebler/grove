import assert from "node:assert/strict";
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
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
