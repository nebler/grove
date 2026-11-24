// An actor (sleepTimeout 3 s) whose onRequest writes 128 MiB of random bytes into its SQLite, 32
// transactions of 16 rows of 256 KiB. Before, at the peak (sampled every 100 ms), after the write, and
// after the actor slept and 40 s more: the engine process's RSS and anonymous memory and its own
// gauges (the cold store's data block cache, its unflushed memtables), this process's anonymous
// memory and RivetKit's pager cache gauge. The engine inherits this process's environment, so the
// engine's settings go on the command line.
// Usage: node 10-engine-caches.mjs
//        RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES=33554432 RIVET__STORAGE__COLD_STORE__UNFLUSHED_BUDGET_BYTES=67108864 node 10-engine-caches.mjs
import { randomFillSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";

const MiB = 1 << 20;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const kib = (file, field) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(file, "latin1"))[1]) * 1024;
const enginePid = () => readdirSync("/proc").find((p) => /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, "latin1").includes("rivet-engine"));
const gauge = (text, name) => Number(new RegExp(`^${name} (\\S+)$`, "m").exec(text)?.[1] ?? NaN);
let registry;
const sample = async () => {
  const engine = await (await fetch("http://127.0.0.1:6430/metrics")).text();
  const host = await (await registry.routes.prometheusMetrics()).text();
  const e = enginePid();
  return {
    engineRss: kib(`/proc/${e}/status`, "VmRSS"), engineAnon: kib(`/proc/${e}/smaps_rollup`, "Anonymous"),
    blockCache: gauge(engine, 'rivet_depot_cold_store_cache_bytes\\{cache="block"\\}'), unflushed: gauge(engine, "rivet_depot_cold_store_unflushed_bytes"),
    hostAnon: kib("/proc/self/smaps_rollup", "Anonymous"), pagerCache: gauge(host, "rivet_rivetkit_sqlite_pager_cache_bytes"),
  };
};
const m = (v) => (v / MiB).toFixed(0).padStart(4);
const show = (label, s) => console.log(`${label.padEnd(26)} engine RSS ${m(s.engineRss)} MiB, anonymous ${m(s.engineAnon)} MiB, block cache ${m(s.blockCache)} MiB, unflushed ${m(s.unflushed)} MiB; host anonymous ${m(s.hostAnon)} MiB, pager cache ${m(s.pagerCache)} MiB`);
const slept = { at: 0 };

const store = actor({
  options: { sleepTimeout: 3000 },
  db: db({ onMigrate: (d) => d.execute("CREATE TABLE IF NOT EXISTS blobs (n INTEGER PRIMARY KEY, v BLOB)") }),
  onSleep: () => { slept.at = performance.now(); },
  onRequest: async (c) => {
    const row = new Uint8Array(256 << 10);
    for (let t = 0; t < 32; t++) {
      await c.db.execute("BEGIN");
      for (let r = 0; r < 16; r++) await c.db.execute("INSERT INTO blobs (v) VALUES (?)", randomFillSync(row));
      await c.db.execute("COMMIT");
    }
    return new Response("stored 134217728 bytes");
  },
});
registry = setup({ use: { store } });
await registry.startAndWait();
const h = createClient("http://127.0.0.1:6420").store.getOrCreate(["one"]);
const url = `http://127.0.0.1:6420/gateway/${await h.resolve()}/request/fill?rvt-namespace=default&rvt-token=default`;
show("before (actor awake)", await sample());
const peak = await sample();
let sampling = true;
const sampler = (async () => { while (sampling) { for (const [k, v] of Object.entries(await sample())) peak[k] = Math.max(peak[k], v); await wait(100); } })();
const answer = await (await fetch(url, { method: "POST" })).text();
sampling = false;
await sampler;
show(`peak (${answer})`, peak);
show("after the write", await sample());
while (!slept.at) await wait(100);
await wait(40_000);
show("slept, 40 s later", await sample());
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
