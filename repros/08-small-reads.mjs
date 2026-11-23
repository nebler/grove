// An actor writes `mib` MiB (default 64) as rows of 256 KiB, 32 rows a transaction, then reads `n`
// slices (default 200) of 300 B, 4 KiB, 64 KiB and 256 KiB of them with
// `SELECT hex(substr(z, ?, ?)) FROM chunks WHERE seq = ?`, one statement each, in row order and at
// random: first moments after writing, then each batch after the actor slept (sleepTimeout 1 s).
// `SELECT 1` n times gives the cost of a statement that reads no page. The same writes and reads
// then run on a plain SQLite file (node:sqlite) in the same process, reopened where the actor slept.
// CPU is the process's own (node, which runs the actor's SQLite) and the engine's, from /proc.
// Usage: node 08-small-reads.mjs [mib] [n]; RIVETKIT_SQLITE_OPT_* in the environment apply.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";

const CHUNK = 256 << 10;
const [mib, n] = [Number(process.argv[2] ?? 64), Number(process.argv[3] ?? 200)];
const rows = (mib << 20) / CHUNK;
const sizes = [300, 4096, 65536, CHUNK];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const enginePid = () => readdirSync("/proc").find((p) => /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, "latin1").includes("rivet-engine"));
const engineMs = () => readFileSync(`/proc/${enginePid()}/stat`, "latin1").split(") ")[1].split(" ").slice(11, 13).reduce((a, t) => a + Number(t) * 10, 0);
const nodeMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
const slept = { n: 0 };

function plan(size, order) {
  let seed = size;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  return Array.from({ length: n }, (_, i) => {
    if (order === "random") return [Math.floor(random() * rows), 1 + Math.floor(random() * (CHUNK - size + 1)), size];
    const at = i * size;
    return [Math.floor(at / CHUNK) % rows, 1 + (at % CHUNK), Math.min(size, CHUNK - (at % CHUNK))];
  });
}

async function timed(read, reads) {
  const ms = [];
  for (const r of reads) {
    const t = performance.now();
    await read(r);
    ms.push(performance.now() - t);
  }
  return ms;
}

const FILL = `WITH RECURSIVE s(seq) AS (SELECT ? UNION ALL SELECT seq + 1 FROM s WHERE seq < ?) INSERT INTO chunks SELECT seq, randomblob(${CHUNK}) FROM s`;
const SLICE = "SELECT hex(substr(z, ?, ?)) AS h FROM chunks WHERE seq = ?";
const store = actor({
  options: { sleepTimeout: 1000, actionTimeout: 600_000 },
  db: db({ onMigrate: (d) => d.execute("CREATE TABLE IF NOT EXISTS chunks (seq INTEGER PRIMARY KEY, z BLOB)") }),
  onSleep: () => { slept.n++; },
  actions: {
    write: async (c) => {
      for (let seq = 0; seq < rows; seq += 32) {
        await c.db.execute(FILL, seq, Math.min(rows, seq + 32) - 1);
      }
    },
    reads: (c, size, order) => timed(([seq, at, len]) => c.db.execute(SLICE, at, len, seq), plan(size, order)),
    noop: (c) => timed(() => c.db.execute("SELECT 1"), plan(1, "row order")),
  },
});

const median = (ms) => [...ms].sort((a, b) => a - b)[Math.floor(ms.length / 2)];
const p90 = (ms) => [...ms].sort((a, b) => a - b)[Math.floor(ms.length * 0.9)];
const sum = (ms) => ms.reduce((a, b) => a + b, 0);
async function measured(label, run, engine = true) {
  const [node0, engine0] = [nodeMs(), engine ? engineMs() : 0];
  const ms = await run();
  const [node1, engine1] = [nodeMs(), engine ? engineMs() : 0];
  console.log(`${label.padEnd(36)} median ${median(ms).toFixed(2).padStart(6)} ms, p90 ${p90(ms).toFixed(2).padStart(6)} ms, all ${sum(ms).toFixed(0).padStart(5)} ms; CPU node ${(node1 - node0).toFixed(0).padStart(5)} ms${engine ? `, engine ${(engine1 - engine0).toFixed(0).padStart(5)} ms` : ""}`);
}

const registry = setup({ use: { store } });
await registry.startAndWait();
const h = createClient("http://127.0.0.1:6420").store.getOrCreate(["one"]);
const options = Object.entries(process.env).filter(([k]) => k.startsWith("RIVETKIT_SQLITE_OPT_")).map(([k, v]) => `${k.slice(20)}=${v}`);
console.log(`actor: ${mib} MiB in ${rows} rows of 256 KiB, ${n} reads a line; settings: ${options.join(" ") || "RivetKit's defaults"}`);
let [t, node0, engine0] = [performance.now(), nodeMs(), engineMs()];
await h.write();
console.log(`written in ${(performance.now() - t).toFixed(0)} ms; CPU node ${(nodeMs() - node0).toFixed(0)} ms, engine ${engineMs() - engine0} ms`);
await measured("no page: SELECT 1", () => h.noop());
for (const size of sizes) for (const order of ["row order", "random"]) await measured(`just written, ${size} B, ${order}`, () => h.reads(size, order));
for (const size of sizes) for (const order of ["row order", "random"]) {
  const before = slept.n;
  while (slept.n === before) await wait(100);
  await wait(500);
  await measured(`after sleep, ${size} B, ${order}`, () => h.reads(size, order));
}
await registry.shutdown(); // stops the engine it started, which outlives a plain exit

const file = "/tmp/08-small-reads.sqlite";
rmSync(file, { force: true });
let plain = new DatabaseSync(file);
plain.exec("PRAGMA journal_mode = DELETE; CREATE TABLE chunks (seq INTEGER PRIMARY KEY, z BLOB)");
console.log(`plain SQLite file, the same ${mib} MiB`);
t = performance.now();
for (let seq = 0; seq < rows; seq += 32) plain.prepare(FILL).run(seq, Math.min(rows, seq + 32) - 1);
console.log(`written in ${(performance.now() - t).toFixed(0)} ms`);
const plainReads = (size, order) => timed(([seq, at, len]) => plain.prepare(SLICE).get(at, len, seq), plan(size, order));
await measured("no page: SELECT 1", () => timed(() => plain.prepare("SELECT 1").get(), plan(1, "row order")), false);
for (const size of sizes) for (const order of ["row order", "random"]) await measured(`just written, ${size} B, ${order}`, () => plainReads(size, order), false);
for (const size of sizes) for (const order of ["row order", "random"]) {
  plain.close();
  plain = new DatabaseSync(file);
  await measured(`reopened, ${size} B, ${order}`, () => plainReads(size, order), false);
}
plain.close();
rmSync(file, { force: true });
process.exit(0);
