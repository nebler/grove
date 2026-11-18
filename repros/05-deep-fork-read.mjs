// A root actor with a table of `rows` rows (default 5,000) of 200 random bytes, forked 16 deep (each
// fork writes one row). The forks at depth 16, 8 and 1, then the root, each asleep (sleepTimeout 1 s),
// read the whole table four times in a row. Then a 17th fork.
// Usage: node 05-deep-fork-read.mjs [rows]
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";

const cell = actor({
  options: { sleepTimeout: 1000 },
  db: db({ onMigrate: (d) => d.execute("CREATE TABLE IF NOT EXISTS t (n INTEGER PRIMARY KEY, v BLOB)") }),
  actions: {
    fill: (c, rows) => c.db.execute("WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < ?) INSERT INTO t SELECT n, randomblob(200) FROM s", rows),
    touch: (c) => c.db.execute("INSERT INTO t (v) VALUES (randomblob(200))"),
    read: async (c) => {
      const t0 = performance.now();
      const [r] = await c.db.execute("SELECT count(*) AS rows, sum(length(v)) AS bytes FROM t");
      return { ...r, sqlMs: Math.round(performance.now() - t0) };
    },
  },
});
const registry = setup({ use: { cell } });
await registry.startAndWait();
const cells = createClient("http://127.0.0.1:6420").cell;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const overloaded = { n: 0 };
async function fork(source, key) {
  for (;;) {
    try {
      return await (await cells.fork(source, { key })).resolve();
    } catch (e) {
      if (e.code !== "overloaded") throw e;
      overloaded.n++;
      await wait(100);
    }
  }
}

const root = await cells.getOrCreate(["root"]).resolve();
await cells.getForId(root).fill(Number(process.argv[2] ?? 5000));
const t0 = performance.now();
const chain = [root];
for (let d = 1; d <= 16; d++) {
  chain.push(await fork(chain.at(-1), [`d${d}`]));
  await cells.getForId(chain.at(-1)).touch();
}
console.log(`16 forks, each followed by one write: ${(performance.now() - t0).toFixed(0)} ms; "overloaded" answers retried: ${overloaded.n}`);
// Each actor asleep before its first read (sleepTimeout 1 s, 4 s wait); three more reads follow at once.
for (const depth of [16, 8, 1, 0]) {
  const [name, id] = [depth ? `depth ${depth}` : "root", chain[depth]];
  await wait(4000);
  const reads = [];
  for (let i = 0; i < 4; i++) {
    const t = performance.now();
    const r = await cells.getForId(id).read();
    reads.push(`SQL ${r.sqlMs} ms, call ${(performance.now() - t).toFixed(0)} ms`);
    if (i === 0) console.log(`${name}: ${r.rows} rows, ${r.bytes} bytes`);
  }
  console.log(`${name}: first read (after sleep) ${reads[0]}; then ${reads.slice(1).join("; ")}`);
}
const deeper = await fork(chain[16], ["d17"]).then(() => "ok", (e) => JSON.stringify({ group: e.group, code: e.code, metadata: e.metadata, message: e.message }));
console.log(`17th fork answers: ${deeper}`);
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
