// An actor with actionTimeout 3 s, whose onRequest and whose action each take 6 s: what each caller
// gets and when, and whether the timed-out onRequest handler is told (its request's abort signal)
// and whether it runs to its end.
// Usage: node 03b-request-timeout.mjs
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";

const now = () => performance.now();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const late = {};
const slow = actor({
  options: { actionTimeout: 3000 },
  onRequest: async (_c, req) => {
    late.start = now();
    req.signal.addEventListener("abort", () => (late.aborted = now()));
    await wait(6000);
    late.done = now();
    return new Response("done after 6 s");
  },
  actions: { work: () => wait(6000).then(() => "done after 6 s") },
});
const registry = setup({ use: { slow } });
await registry.startAndWait();
const h = createClient("http://127.0.0.1:6420").slow.getOrCreate(["one"]);
const url = `http://127.0.0.1:6420/gateway/${await h.resolve()}/request/x?rvt-namespace=default&rvt-token=default`;

const viaRequest = () => fetch(url).then(async (r) => `${r.status} ${(await r.text()).replace(/"actor":\{[^}]*\},/, "").slice(0, 120)}`);
for (const [what, call] of [["onRequest", viaRequest], ["action", () => h.work()]]) {
  const t0 = now();
  const r = await call().catch((e) => `${e.group}.${e.code}: ${e.message}`);
  console.log(`actionTimeout 3 s, ${what} taking 6 s: answered after ${(now() - t0).toFixed(0)} ms: ${r}`);
}
await wait(4000);
const ms = (x) => (x ? `${(x - late.start).toFixed(0)} ms` : "never");
console.log(`the timed-out onRequest handler: its request's signal aborted at ${ms(late.aborted)}; the handler reached its end at ${ms(late.done)}`);
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
