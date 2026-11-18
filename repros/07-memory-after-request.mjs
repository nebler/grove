// An actor (sleepTimeout 3 s) whose onRequest reads a 30 MiB body and stores it in its SQLite as 30
// rows of 1 MiB (with `discard`, reads it and stores nothing). The process's RSS, anonymous memory,
// V8 heap and external memory: before, at the peak (sampled every 20 ms), after a forced GC, and
// after the actor slept and another forced GC. The engine is a separate process; its RSS is beside.
// Usage: node --expose-gc 07-memory-after-request.mjs [discard]
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { promisify } from "node:util";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";

const MiB = 1 << 20;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const kib = (file, field) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(file, "latin1"))[1]) * 1024;
const enginePid = () => readdirSync("/proc").find((p) => /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, "latin1").includes("rivet-engine"));
const sample = () => {
  const m = process.memoryUsage();
  return { rss: m.rss, anon: kib("/proc/self/smaps_rollup", "Anonymous"), heap: m.heapUsed, external: m.external, engine: kib(`/proc/${enginePid()}/status`, "VmRSS") };
};
const show = (label, m) => console.log(`${label.padEnd(30)} RSS ${(m.rss / MiB).toFixed(0).padStart(4)} MiB, anonymous ${(m.anon / MiB).toFixed(0).padStart(4)} MiB, heap ${(m.heap / MiB).toFixed(0).padStart(3)} MiB, external ${(m.external / MiB).toFixed(0).padStart(3)} MiB; engine RSS ${(m.engine / MiB).toFixed(0).padStart(4)} MiB`);
const slept = { at: 0 };
const discard = process.argv[2] === "discard";

const store = actor({
  options: { sleepTimeout: 3000 },
  db: db({ onMigrate: (d) => d.execute("CREATE TABLE IF NOT EXISTS blobs (n INTEGER PRIMARY KEY, v BLOB)") }),
  onSleep: () => { slept.at = performance.now(); },
  onRequest: async (c, req) => {
    const body = new Uint8Array(await req.arrayBuffer());
    for (let i = 0; i < body.length && !discard; i += MiB) await c.db.execute("INSERT INTO blobs (v) VALUES (?)", body.subarray(i, i + MiB));
    return new Response(`${discard ? "read" : "stored"} ${body.length} bytes`);
  },
});
const registry = setup({ use: { store } });
await registry.startAndWait();
const h = createClient("http://127.0.0.1:6420").store.getOrCreate(["one"]);
const url = `http://127.0.0.1:6420/gateway/${await h.resolve()}/request/up?rvt-namespace=default&rvt-token=default`;
await fetch(url, { method: "POST", body: "warm" }); // the actor is up; it stores 4 bytes
globalThis.gc();
show("before (actor awake)", sample());
const peak = sample();
const sampler = setInterval(() => { for (const [k, v] of Object.entries(sample())) peak[k] = Math.max(peak[k], v); }, 20);
// The 30 MiB is sent from a child process, so this process's memory is the actor's host only.
const send = `fetch(process.argv[1], { method: "POST", body: Buffer.alloc(30 << 20, 7) }).then((r) => r.text()).then((t) => process.stdout.write(t))`;
const answer = (await promisify(execFile)(process.execPath, ["-e", send, url])).stdout;
clearInterval(sampler);
show(`peak during (${answer})`, peak);
globalThis.gc();
await wait(500);
show("after the request, forced GC", sample());
while (!slept.at) await wait(100);
await wait(1000);
globalThis.gc();
show("after the actor slept, GC", sample());
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
