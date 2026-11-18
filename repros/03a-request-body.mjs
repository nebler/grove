// Posts 64 MiB to an actor's onRequest through the engine's gateway: 1 MiB, a 3 s pause, then the
// rest. The handler notes when it is entered and when each chunk of the body reaches it; the node
// process's RSS and the engine's are sampled every 20 ms.
// Usage: node 03a-request-body.mjs
import { readFileSync, readdirSync } from "node:fs";
import { request } from "node:http";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";

const MiB = 1 << 20;
const now = () => performance.now();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const engineRss = () => {
  const pid = readdirSync("/proc").find((p) => /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, "latin1").includes("rivet-engine"));
  return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "latin1"))[1]) * 1024;
};
const seen = {};
const upload = actor({
  onRequest: async (_c, req) => {
    Object.assign(seen, { entered: now(), chunks: 0, bytes: 0 });
    for await (const chunk of req.body) Object.assign(seen, { chunks: seen.chunks + 1, bytes: seen.bytes + chunk.length, first: seen.first ?? now(), last: now() });
    return new Response("ok");
  },
});
const registry = setup({ use: { upload } });
await registry.startAndWait();
const id = await createClient("http://127.0.0.1:6420").upload.getOrCreate(["one"]).resolve();
const url = `http://127.0.0.1:6420/gateway/${id}/request/up?rvt-namespace=default&rvt-token=default`;

const body = Buffer.alloc(64 * MiB, 7);
const base = { node: process.memoryUsage().rss, engine: engineRss() };
const peaks = { ...base };
const sampler = setInterval(() => Object.assign(peaks, { node: Math.max(peaks.node, process.memoryUsage().rss), engine: Math.max(peaks.engine, engineRss()) }), 20);
const sent = {};
const res = await new Promise((resolve, reject) => {
  const req = request(url, { method: "POST", headers: { "content-length": body.length } }, resolve).on("error", reject);
  sent.first = now();
  req.write(body.subarray(0, MiB));
  wait(3000).then(() => req.end(body.subarray(MiB), () => (sent.last = now())));
});
const answer = `${res.statusCode} ${Buffer.concat(await res.toArray()).toString().slice(0, 100)}`;
clearInterval(sampler);
const t = (x) => `${(x - sent.first).toFixed(0)} ms`;
console.log(`client: first byte sent at 0 ms, last byte sent at ${t(sent.last)}; answer ${answer}`);
console.log(`handler: entered at ${t(seen.entered)}, first chunk at ${t(seen.first)}, last at ${t(seen.last)}; ${seen.chunks} chunks, ${seen.bytes} bytes`);
console.log(`RSS growth at peak: node (actor and client) +${((peaks.node - base.node) / MiB).toFixed(0)} MiB, engine +${((peaks.engine - base.engine) / MiB).toFixed(0)} MiB`);
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
