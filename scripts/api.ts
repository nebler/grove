// Calls the API from the command line: tsx scripts/api.ts <namespace> <action> [JSON args...]
// Repo actions: tsx scripts/api.ts <namespace>/<repo> <action> [JSON args...]
import { createClient } from "rivetkit/client";
import type { registry } from "../src/server.ts";

const client = createClient<typeof registry>(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");
const [target, action, ...rest] = process.argv.slice(2);
const args = rest.map((a) => { try { return JSON.parse(a); } catch { return a; } });
const handle: any = target.includes("/") ? client.repo.get(target.split("/")) : client.namespace.getOrCreate([target]);
// TIMES=n makes the same call n times at once (to test what happens when calls race).
const times = Number(process.env.TIMES ?? 1);
Promise.allSettled(Array.from({ length: times }, () => handle[action](...args))).then((results) => {
  for (const r of results) {
    if (r.status === "fulfilled") console.log(JSON.stringify(r.value, null, 2));
    else { const e: any = r.reason; console.log(JSON.stringify({ error: { group: e?.group, code: e?.code, message: e?.message, metadata: e?.metadata } })); }
  }
  process.exit(results.every((r) => r.status === "fulfilled") ? 0 : 1);
});
