// Part 1, engine up: a connection to an actor key nobody made (`get`, not getOrCreate) and an action
// call on it, watched for 30 s. Part 2, in a child process with no engine: a client pointed at a port
// nothing listens on calls an action, watched for 60 s; the child's log lines are counted.
// Usage: node 06-absent-and-unreachable.mjs
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const since = (t0) => `${(performance.now() - t0).toFixed(0)} ms`;
const watch = async (label, promise, ms) => {
  const t0 = performance.now();
  const r = await Promise.race([promise.then((v) => `resolved ${JSON.stringify(v)}`, (e) => `rejected ${e.group}.${e.code}: ${String(e.message).slice(0, 120)}`), wait(ms).then(() => "still pending")]);
  console.log(`${label}: ${r} after ${since(t0)}`);
};

if (process.argv[2] === "unreachable") {
  await watch("engine unreachable, action call", createClient("http://127.0.0.1:6499").cell.getOrCreate(["x"]).ping(), 60_000);
  process.exit(0);
}

const registry = setup({ use: { cell: actor({ actions: { ping: () => 1 } }) } });
await registry.startAndWait();
const absent = createClient("http://127.0.0.1:6420").cell.get(["nobody"]);
await watch("absent actor, action call", absent.ping(), 30_000);
const conn = absent.connect();
const seen = [];
const t0 = performance.now();
conn.onStatusChange((s) => seen.push(`${s}@${since(t0)}`));
conn.onError((e) => seen.push(`error ${e.group}.${e.code}@${since(t0)}`));
await wait(30_000);
console.log(`absent actor, connection over 30 s: ${seen.length} events; first 6: ${seen.slice(0, 6).join(", ")}; last: ${seen.at(-1)}`);
await conn.dispose();
await registry.shutdown(); // stops the engine it started, which outlives a plain exit

const child = await promisify(execFile)(process.execPath, [process.argv[1], "unreachable"], { timeout: 90_000 }).catch((e) => e);
const lines = `${child.stdout}${child.stderr}`.trim().split("\n");
console.log(lines.find((l) => l.startsWith("engine unreachable")) ?? `child ended with ${child.code ?? child.signal}`);
const logs = lines.filter((l) => !l.startsWith("engine unreachable"));
console.log(`engine unreachable: ${logs.length} log lines; distinct messages: ${[...new Set(logs.map((l) => /msg="([^"]*)"|message="([^"]*)"/.exec(l)?.slice(1).find(Boolean) ?? l.slice(0, 80)))].slice(0, 5).join(" | ")}`);
process.exit(0);
