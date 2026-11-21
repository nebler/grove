import assert from "node:assert/strict";
import { once } from "node:events";
import { type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import { proxyHttp } from "../src/proxy.js";

async function url(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  // SAFETY: the server listens on a TCP port, which returns an AddressInfo.
  const address = server.address() as AddressInfo;

  return `http://127.0.0.1:${address.port}`;
}

async function streaming(test: (reader: ReadableStreamDefaultReader<Uint8Array>, upstream: ServerResponse) => Promise<void>) {
  const arrived = Promise.withResolvers<ServerResponse>();

  const origin = createServer((_req, res) => {
    res.writeHead(200).write("first chunk");
    arrived.resolve(res);
  });

  const target = await url(origin);
  const front = createServer((req, res) => proxyHttp(req, res, target, {}, () => res.destroy()));

  try {
    const response = await fetch(await url(front), { signal: AbortSignal.timeout(2000) });
    const reader = response.body?.getReader();

    assert.ok(reader);
    assert.equal(Buffer.from((await reader.read()).value ?? []).toString(), "first chunk");
    await test(reader, await arrived.promise);
  } finally {
    for (const server of [front, origin]) {
      server.close();
      server.closeAllConnections();
    }
  }
}

it("ends the client response with an error when the gateway drops mid-stream", async () => {
  await streaming(async (reader, upstream) => {
    upstream.destroy();
    await assert.rejects(reader.read(), TypeError);
  });
});

it("closes the gateway request when the client stops reading", async () => {
  await streaming(async (reader, upstream) => {
    const closed = once(upstream, "close", { signal: AbortSignal.timeout(1500) });

    await reader.cancel();
    await closed;
    assert.equal(upstream.writableFinished, false);
  });
});
