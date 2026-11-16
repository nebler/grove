// Calls the API from the command line: tsx scripts/api.ts <namespace> <action> [JSON args...]
// Repo actions: tsx scripts/api.ts <namespace>/<repo> <action> [JSON args...]
import { createClient } from "rivetkit/client";
import type { registry } from "../src/server.ts";

const client = createClient<typeof registry>(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");
const [target, action, ...rest] = process.argv.slice(2);
const args = rest.map((a) => { try { return JSON.parse(a); } catch { return a; } });
const handle: any = target.includes("/") ? client.repo.get(target.split("/")) : client.namespace.getOrCreate([target]);
handle[action](...args).then(
  (r: unknown) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); },
  (e: any) => { console.log(JSON.stringify({ error: { group: e?.group, code: e?.code, message: e?.message } })); process.exit(1); },
);
