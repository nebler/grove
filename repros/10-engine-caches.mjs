import { randomFillSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";

const MiB = 1 << 20;
const SLEEP_WAIT_MS = 60_000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const kib = (file, field) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(readFileSync(file, "latin1"))[1]) * 1024;
const cmdline = (p) => {
  try {
    return readFileSync(`/proc/${p}/cmdline`, "latin1");
  } catch {
    return "";
  }
};
const enginePids = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p) && cmdline(p).includes("rivet-engine"));
const gauge = (text, name) => Number(new RegExp(`^${name} (\\S+)$`, "m").exec(text)?.[1] ?? NaN);
const m = (v) => (v / MiB).toFixed(0).padStart(4);
const show = (label, s) => console.log(`${label.padEnd(26)} engine RSS ${m(s.engineRss)} MiB, anonymous ${m(s.engineAnon)} MiB, block cache ${m(s.blockCache)} MiB, unflushed ${m(s.unflushed)} MiB; host anonymous ${m(s.hostAnon)} MiB, pager cache ${m(s.pagerCache)} MiB`);
const sleeps = [];

const store = actor({
  options: { sleepTimeout: 3000 },
  db: db({ onMigrate: (d) => d.execute("CREATE TABLE IF NOT EXISTS blobs (n INTEGER PRIMARY KEY, v BLOB)") }),
  onSleep: () => { sleeps.push(performance.now()); },
  onRequest: async (c) => {
    const [{ n }] = await c.db.execute("SELECT count(*) AS n FROM blobs");
    if (Number(n) !== 0) return new Response(`the actor already holds ${n} rows: run in a fresh container`, { status: 409 });
    const row = new Uint8Array(256 << 10);
    for (let t = 0; t < 32; t++) {
      await c.db.execute("BEGIN");
      for (let r = 0; r < 16; r++) await c.db.execute("INSERT INTO blobs (v) VALUES (?)", randomFillSync(row));
      await c.db.execute("COMMIT");
    }
    return new Response("stored 134217728 bytes");
  },
});
const registry = setup({ use: { store } });
try {
  await registry.startAndWait();
  const engines = enginePids();
  if (engines.length !== 1) throw new Error(`expected one rivet-engine process, found ${engines.length}: run in a fresh container`);
  const [engine] = engines;
  const sample = async () => {
    const metrics = await (await fetch("http://127.0.0.1:6430/metrics")).text();
    const host = await (await registry.routes.prometheusMetrics()).text();
    return {
      engineRss: kib(`/proc/${engine}/status`, "VmRSS"), engineAnon: kib(`/proc/${engine}/smaps_rollup`, "Anonymous"),
      blockCache: gauge(metrics, 'rivet_depot_cold_store_cache_bytes\\{cache="block"\\}'), unflushed: gauge(metrics, "rivet_depot_cold_store_unflushed_bytes"),
      hostAnon: kib("/proc/self/smaps_rollup", "Anonymous"), pagerCache: gauge(host, "rivet_rivetkit_sqlite_pager_cache_bytes"),
    };
  };
  const h = createClient("http://127.0.0.1:6420").store.getOrCreate(["one"]);
  const url = `http://127.0.0.1:6420/gateway/${await h.resolve()}/request/fill?rvt-namespace=default&rvt-token=default`;
  show("before (actor awake)", await sample());
  const peak = await sample();
  let sampling = true;
  const sampled = (async () => { while (sampling) { for (const [k, v] of Object.entries(await sample())) peak[k] = Math.max(peak[k], v); await wait(100); } })().then(() => null, (e) => e);
  const write = fetch(url, { method: "POST" }).then(async (r) => ({ ok: r.ok, status: r.status, answer: await r.text() }));
  const [written, samplerFailed] = await Promise.allSettled([write.finally(() => { sampling = false; }), sampled]);
  if (written.status === "rejected") throw written.reason;
  if (samplerFailed.value) throw samplerFailed.value;
  const { ok, status, answer } = written.value;
  if (!ok) throw new Error(`the write failed: ${status} ${answer}`);
  const sleptBefore = sleeps.length;
  show(`each one's peak (${answer})`, peak);
  show("after the write", await sample());
  const deadline = performance.now() + SLEEP_WAIT_MS;
  while (sleeps.length === sleptBefore) {
    if (performance.now() > deadline) throw new Error(`the actor did not sleep within ${SLEEP_WAIT_MS} ms`);
    await wait(100);
  }
  await wait(40_000);
  show("slept, 40 s later", await sample());
} finally {
  await registry.shutdown();
}
process.exit(0);
