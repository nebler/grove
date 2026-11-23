import { execSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";

const [role, ...args] = process.argv.slice(2);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
const fail = (why) => { throw new Error(why); };

async function parent() {
  const [mib = "64", n = "200", sampling = ""] = [role, ...args];
  const listening = await new Promise((r) => { const s = connect(6420, "127.0.0.1", () => { s.destroy(); r(true); }).on("error", () => r(false)); });
  if (listening) fail("something already listens on 127.0.0.1:6420; stop the engine that runs there first");
  const given = process.env.RIVETKIT_STORAGE_PATH;
  if (given && existsSync(join(given, ".rivetkit"))) fail(`${given}/.rivetkit already exists; give RIVETKIT_STORAGE_PATH a new directory`);
  const storage = given ?? mkdtempSync(join(tmpdir(), "09-small-reads-"));
  mkdirSync(storage, { recursive: true });
  const rawPath = join(storage, "raw.log");
  const raw = createWriteStream(rawPath);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "child", mib, n, sampling], {
    env: { ...process.env, RIVET_LOG_LEVEL: "info", RIVETKIT_STORAGE_PATH: storage }, stdio: ["ignore", "pipe", "pipe"],
  });
  const ours = new Set();
  let ops = [];
  let incomplete = "";
  const field = (line, k) => new RegExp(` ${k}=("[^"]*"|\\S+)`).exec(line)?.[1] ?? "";
  const lines = (stream) => createInterface({ input: stream }).on("line", (line) => {
    raw.write(`${line}\n`);
    if (line.startsWith("= ")) console.log(line.slice(2));
    else if (line.startsWith("@phase")) ops = [];
    else if (line.startsWith("@end ")) {
      const expected = Number(line.slice(5));
      if (sampling === "default-sampling" || !expected) return;
      if (ops.length !== expected) incomplete ||= `a batch logged ${ops.length} of its ${expected} statement profiles`;
      const sum = (k) => ops.reduce((a, o) => a + o[k], 0);
      console.log(`    profile: ${ops.length} statements; total_ns median ${(median(ops.map((o) => o.total)) / 1e6).toFixed(3)} ms, sqlite_execution_ns median ${(median(ops.map((o) => o.exec)) / 1e6).toFixed(3)} ms; pages asked of the VFS ${sum("asked")}, missed ${sum("missed")}; get_pages requests ${sum("requests")}, pages returned ${sum("returned")}`);
    } else if (line.includes('message="sqlite fingerprint catalog"')) {
      const identity = field(line, "identity");
      if (identity.startsWith('"SELECT hex(substr') || identity === '"SELECT 1"') ours.add(field(line, "fingerprint"));
    } else if (line.includes('message="sampled SQLite operation profile"') && ours.has(field(line, "fingerprint"))) {
      ops.push({
        total: Number(field(line, "total_ns")), exec: Number(field(line, "sqlite_execution_ns")),
        asked: Number(field(line, "sqlite_requested_pages")), missed: Number(field(line, "cache_miss_pages")),
        requests: (field(line, "get_pages_requests").match(/Some\(/g) ?? []).length + Number(field(line, "omitted_get_pages_requests")),
        returned: Number(field(line, "response_present_pages")),
      });
    }
  });
  lines(child.stdout);
  lines(child.stderr);
  const code = await new Promise((r) => child.on("exit", (c) => r(c ?? 1)));
  await new Promise((r) => raw.end(r));
  if (code !== 0 || incomplete) {
    console.error(`failed: ${incomplete || `the measuring process exited with ${code}`}; its whole log is ${rawPath}`);
    for (const line of readFileSync(rawPath, "utf8").split("\n").filter((l) => /error|Error|failed|refuse/.test(l)).slice(-5)) console.error(`  ${line}`);
    process.exit(1);
  }
  if (!given) rmSync(storage, { recursive: true, force: true });
}

async function child() {
  const CHUNK = 256 << 10;
  const [mib, n, sampling] = [Number(args[0]), Number(args[1]), args[2]];
  const rows = (mib << 20) / CHUNK;
  const sizes = [300, 4096, 65536, CHUNK];
  const tick = 1000 / Number(execSync("getconf CLK_TCK").toString());
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const say = (s) => process.stdout.write(`= ${s}\n`);
  const ticks = (stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ").slice(11, 13).reduce((a, t) => a + Number(t), 0);
  const read = (file) => { try { return readFileSync(file, "latin1"); } catch { return undefined; } };
  let engines = [];
  const findEngines = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p) && read(`/proc/${p}/cmdline`)?.includes("rivet-engine"));
  const threads = () => {
    const by = new Map();
    for (const tid of readdirSync("/proc/self/task")) {
      const stat = read(`/proc/self/task/${tid}/stat`);
      if (!stat) continue;
      const name = tid === String(process.pid) ? "main" : stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")).replace(/[-_]?\d+$/, "");
      by.set(name, (by.get(name) ?? 0) + ticks(stat) * tick);
    }
    for (const p of engines) by.set("rivet-engine", (by.get("rivet-engine") ?? 0) + ticks(read(`/proc/${p}/stat`) ?? ") x x x x x x x x x x x 0 0") * tick);
    return by;
  };

  function plan(size, order) {
    let seed = size;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    return Array.from({ length: n }, (_, i) => {
      if (order === "random") return [Math.floor(random() * rows), 1 + Math.floor(random() * (CHUNK - size + 1)), size];
      const at = i * size;
      return [Math.floor(at / CHUNK) % rows, 1 + (at % CHUNK), Math.min(size, CHUNK - (at % CHUNK))];
    });
  }

  async function timed(run, reads) {
    const ms = [];
    for (const r of reads) {
      const t = performance.now();
      const result = await run(r);
      ms.push(performance.now() - t);
      if (r.length && String(result ?? "").length !== 2 * r[2]) fail(`a slice of ${r[2]} bytes at ${r[1]} in row ${r[0]} came back with ${String(result ?? "").length} hex digits`);
    }
    return ms;
  }

  const FILL = `WITH RECURSIVE s(seq) AS (SELECT ? UNION ALL SELECT seq + 1 FROM s WHERE seq < ?) INSERT INTO chunks SELECT seq, randomblob(${CHUNK}) FROM s`;
  const SLICE = "SELECT hex(substr(z, ?, ?)) FROM chunks WHERE seq = ?";
  const profiling = sampling === "default-sampling" ? undefined : { baselineSampleRate: 1, maxDiagnosticEventsPerMinute: 1_000_000, diagnosticEventQueueCapacity: 100_000 };
  const slept = { n: 0 };
  const store = actor({
    options: { sleepTimeout: 1000, actionTimeout: 600_000 },
    db: db({ profiling, onMigrate: (d) => d.execute("CREATE TABLE IF NOT EXISTS chunks (seq INTEGER PRIMARY KEY, z BLOB)") }),
    onSleep: () => { slept.n++; },
    actions: {
      write: async (c) => {
        const [found] = await c.db.execute("SELECT count(*) AS n FROM chunks");
        if (found?.n) fail(`the actor's table already holds ${found.n} rows: its storage is not fresh`);
        for (let seq = 0; seq < rows; seq += 32) await c.db.execute(FILL, seq, Math.min(rows, seq + 32) - 1);
      },
      idle: async (c, ms) => { await wait(ms); return []; },
      reads: (c, size, order) => timed(async ([seq, at, len]) => Object.values((await c.db.execute(SLICE, at, len, seq))[0] ?? {})[0], plan(size, order)),
      noop: (c) => timed(() => c.db.execute("SELECT 1"), Array.from({ length: n }, () => [])),
    },
  });

  async function measured(label, run, statements = 0) {
    process.stdout.write("@phase\n");
    const before = threads();
    const ms = await run();
    const after = threads();
    const cpu = [...after].flatMap(([k, v]) => (v > (before.get(k) ?? 0) ? [[k, v - (before.get(k) ?? 0)]] : [])).sort((a, b) => b[1] - a[1]);
    const all = ms.reduce((a, b) => a + b, 0);
    say(`${label.padEnd(34)} median ${median(ms).toFixed(3)} ms, sum ${all.toFixed(0)} ms; CPU ms over the batch: ${cpu.slice(0, 5).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(", ") || "none"}`);
    await wait(500);
    process.stdout.write(`@end ${statements}\n`);
  }

  const registry = setup({ use: { store } });
  await registry.startAndWait();
  try {
    engines = findEngines();
    if (engines.length !== 1) fail(`${engines.length} rivet-engine processes are running; the engine's CPU would not be this run's`);
    const h = createClient("http://127.0.0.1:6420").store.getOrCreate(["one"]);
    const options = Object.entries(process.env).filter(([k]) => k.startsWith("RIVETKIT_SQLITE_OPT_")).map(([k, v]) => `${k.slice(20)}=${v}`);
    say(`actor: ${mib} MiB in ${rows} rows of 256 KiB, ${n} statements a batch, ${profiling ? "every statement profiled" : "RivetKit's default sampling"}; settings: ${options.join(" ") || "RivetKit's defaults"}`);
    await measured("write", async () => { const t = performance.now(); await h.write(); return [performance.now() - t]; });
    const awake = slept.n;
    await h.idle(3000);
    await measured("nothing, 2 s, awake", () => h.idle(2000));
    await measured("SELECT 1", () => h.noop(), n);
    for (const size of sizes) for (const order of ["row order", "random"]) await measured(`awake, written before, ${size} B, ${order}`, () => h.reads(size, order), n);
    if (slept.n !== awake) fail("the actor slept during the batches meant to run awake");
    for (const size of sizes) for (const order of ["row order", "random"]) {
      const before = slept.n;
      while (slept.n === before) await wait(100);
      await wait(500);
      await measured(`after sleep, ${size} B, ${order}`, () => h.reads(size, order), n);
    }
  } finally {
    await registry.shutdown();
  }
  engines = [];

  const file = join(tmpdir(), `09-small-reads-${process.pid}.sqlite`);
  let plain = new DatabaseSync(file);
  try {
    plain.exec("PRAGMA journal_mode = DELETE; CREATE TABLE chunks (seq INTEGER PRIMARY KEY, z BLOB)");
    say(`node:sqlite file (SQLite ${plain.prepare("SELECT sqlite_version() AS v").get().v}), the same ${mib} MiB, the engine stopped`);
    for (let seq = 0; seq < rows; seq += 32) plain.prepare(FILL).run(seq, Math.min(rows, seq + 32) - 1);
    const plainReads = (size, order) => timed(async ([seq, at, len]) => Object.values(plain.prepare(SLICE).get(at, len, seq) ?? {})[0], plan(size, order));
    await measured("SELECT 1", () => timed(async () => plain.prepare("SELECT 1").get(), Array.from({ length: n }, () => [])));
    for (const size of sizes) for (const order of ["row order", "random"]) await measured(`written before, ${size} B, ${order}`, () => plainReads(size, order));
    for (const size of sizes) for (const order of ["row order", "random"]) {
      plain.close();
      plain = new DatabaseSync(file);
      await measured(`reopened, ${size} B, ${order}`, () => plainReads(size, order));
    }
  } finally {
    plain.close();
    rmSync(file, { force: true });
  }
}

try {
  await (role === "child" ? child() : parent());
  process.exit(0);
} catch (e) {
  console.error(`failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
