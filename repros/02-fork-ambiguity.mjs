// Forks an actor, then at once forks the fork, 15 deep, in `rounds` chains (default 40), `parallel`
// at a time (default 4). Each step forks the same source twice at the same moment (the chain's next
// link and a sibling) and then calls the new link. Every answer is counted. After an "overloaded"
// answer it asks whether the key now has an actor, then sends the same fork again and counts that.
// Usage: node 02-fork-ambiguity.mjs [rounds] [parallel]
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";

const cell = actor({
  db: db({ onMigrate: (d) => d.execute("CREATE TABLE IF NOT EXISTS t (n INTEGER)") }),
  actions: { add: async (c) => (await c.db.execute("INSERT INTO t VALUES (1) RETURNING rowid AS k"))[0].k },
});
const registry = setup({ use: { cell } });
await registry.startAndWait();
const cells = createClient("http://127.0.0.1:6420").cell;
const tally = new Map();
const bump = (k) => tally.set(k, (tally.get(k) ?? 0) + 1);
const errors = new Map();
const named = (e) => {
  const n = e.group ? `${e.group}.${e.code}` : `untyped: ${e.message}`;
  if (!errors.has(n)) errors.set(n, { group: e.group, code: e.code, metadata: e.metadata, message: e.message });
  return n;
};
const exists = (key) => cells.get(key).resolve().then(() => "the key has an actor", (e) => `the key has none (${named(e)})`);

async function fork(source, key, what) {
  try {
    const id = await (await cells.fork(source, { key })).resolve();
    bump(`${what}: ok`);
    return id;
  } catch (e) {
    bump(`${what}: ${named(e)}`);
    if (e.code !== "overloaded") return null;
    const seen = await exists(key);
    const retry = await cells.fork(source, { key }).then(() => "ok", named);
    bump(`${what} answered overloaded; then ${seen}; the same fork again answers ${retry}`);
    return cells.get(key).resolve().catch(() => null);
  }
}

const [rounds, parallel] = [Number(process.argv[2] ?? 40), Number(process.argv[3] ?? 4)];
const t0 = performance.now();
const chain = async (r) => {
  let source = await cells.getOrCreate([`root${r}`]).resolve();
  await cells.getForId(source).add();
  for (let d = 1; d <= 15 && source; d++) {
    const [next] = await Promise.all([fork(source, [`r${r}`, `d${d}`], "fork"), fork(source, [`r${r}`, `d${d}`, "sibling"], "sibling fork")]);
    if (next) bump(`first call on the new fork: ${await cells.getForId(next).add().then(() => "ok", named)}`);
    source = next;
  }
};
for (let r = 0; r < rounds; r += parallel) await Promise.all(Array.from({ length: Math.min(parallel, rounds - r) }, (_, i) => chain(r + i)));
console.log(`${rounds} chains, ${parallel} at a time, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
for (const [k, n] of [...tally].sort()) console.log(`${String(n).padStart(5)}  ${k}`);
for (const [n, e] of errors) console.log(`${n}: ${JSON.stringify(e)}`);
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
