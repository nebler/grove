// Prints the next N branchMoved events of a repo: tsx scripts/watch.ts <namespace>/<repo> [N]
import { createClient } from "rivetkit/client";
import type { registry } from "../src/registry.js";

const client = createClient<typeof registry>(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");
const [target = "", n = "1"] = process.argv.slice(2);
const [ns = "", repo = ""] = target.split("/");
const conn = client.repo.get([ns, await client.namespace.getOrCreate([ns]).repoId(repo)]).connect();
let left = Number(n);

conn.on("branchMoved", (...event) => {
  console.log("branchMoved", JSON.stringify(event[0]));

  if (--left === 0) process.exit(0);
});

setTimeout(() => {
  console.log("timeout");
  process.exit(1);
}, 30000);
