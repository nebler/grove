// Actors with sleepTimeout 2 s. For each case: one action call and 6 s with nothing open; then a
// connection held open for 12 s (with or without an event subscription); then 6 s after it closes.
// Prints when onSleep and onWake ran, in ms from the start of each phase.
// Usage: node 04-subscription-awake.mjs
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let phase = { at: 0, events: [] };
const mark = (what) => phase.events.push(`${what} ${(performance.now() - phase.at).toFixed(0)}`);
const hooks = (options) => actor({ options: { sleepTimeout: 2000, ...options }, onWake: () => mark("wake"), onSleep: () => mark("sleep"), actions: { ping: () => 1 } });
const registry = setup({ use: { plain: hooks({}), hibernating: hooks({ canHibernateWebSocket: true }) } });
await registry.startAndWait();
const client = createClient("http://127.0.0.1:6420");

async function run(name, kind, subscribe) {
  const h = client[kind].getOrCreate([name]);
  const report = (label, ms) => console.log(`${name.padEnd(36)} ${label.padEnd(26)} ${phase.events.join(", ") || "no sleep or wake"} (phase ${ms} ms)`);
  phase = { at: performance.now(), events: [] };
  await h.ping();
  await wait(6000);
  report("one call, nothing open", 6000);
  phase = { at: performance.now(), events: [] };
  const conn = h.connect();
  if (subscribe) conn.on("moved", () => {});
  await new Promise((r) => conn.onOpen(r));
  await wait(12000);
  report(`connection open${subscribe ? ", subscribed" : ""}`, 12000);
  phase = { at: performance.now(), events: [] };
  await conn.dispose();
  await wait(6000);
  report("after the connection closed", 6000);
}

await run("default options, subscription", "plain", true);
await run("default options, no subscription", "plain", false);
await run("canHibernateWebSocket, subscription", "hibernating", true);
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
