// An action carrying a Uint8Array as its argument (`take`) and as its result (`give`), 1 to 30 MiB.
// Usage: node 01-action-bytes.mjs [limitMiB]. With a limit, the registry's maxIncomingMessageSize and
// maxOutgoingMessageSize are that many MiB; without it, RivetKit's defaults. Each call runs in a
// child process of its own, so the child's peak RSS is that one call's client. (Spawned without
// blocking: this process hosts the actor.)
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";

const MiB = 1 << 20;
const bytes = actor({ actions: { take: (_c, b) => b.length, give: (_c, n) => new Uint8Array(n).fill(7) } });

if (process.argv[2] === "client") {
  const [dir, mib] = [process.argv[3], Number(process.argv[4])];
  const h = createClient("http://127.0.0.1:6420").bytes.getOrCreate(["one"]);
  await h.take(new Uint8Array(1)); // the actor is up and the client warm before measuring
  const n = Math.floor(mib * MiB);
  const arg = dir === "arg" ? new Uint8Array(n).fill(7) : null;
  const rss0 = process.memoryUsage().rss;
  const t0 = performance.now();
  let result;
  try {
    const r = dir === "arg" ? await h.take(arg) : await h.give(n);
    result = `ok ${dir === "arg" ? r : r.length} bytes`;
  } catch (e) {
    result = `${e.group}.${e.code}: ${String(e.message).slice(0, 110)}`;
  }
  const ms = performance.now() - t0;
  const peak = process.resourceUsage().maxRSS * 1024;
  console.log(`${dir.padEnd(6)} ${String(mib).padStart(4)} MiB  ${ms.toFixed(0).padStart(6)} ms  client RSS +${((peak - rss0) / MiB).toFixed(0).padStart(4)} MiB  ${result}`);
  process.exit(0);
}

const limit = Number(process.argv[2] ?? 0);
const config = { use: { bytes } };
if (limit) Object.assign(config, { maxIncomingMessageSize: limit * MiB, maxOutgoingMessageSize: limit * MiB });
const registry = setup(config);
await registry.startAndWait();
console.log(`limits: ${limit ? `${limit} MiB in and out` : "RivetKit's defaults"}; rivetkit ${JSON.parse(readFileSync(new URL("node_modules/rivetkit/package.json", import.meta.url))).version}`);
for (const dir of ["arg", "result"]) {
  for (const mib of [1, 8, 11.9, 12, 16, 30]) {
    const r = await promisify(execFile)(process.execPath, [process.argv[1], "client", dir, String(mib)], { timeout: 180_000, maxBuffer: 64 * MiB }).catch((e) => e);
    console.log(r.stdout.trim() || `${dir} ${mib} MiB: child ended with ${r.code ?? r.signal}: ${r.stderr.trim().split("\n").slice(-2).join(" | ")}`);
  }
}
console.log(`server peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MiB`);
// The engine's own log, for what the client sees only as core.internal_error.
const logs = `${homedir()}/.rivetkit/var/logs/rivet-engine`;
const engineLog = readFileSync(`${logs}/${readdirSync(logs).sort().at(-1)}`, "utf8"); // this run's engine
for (const m of ["gateway request failed", "Envoy connection closed"]) console.log(`engine log, "${m}": ${engineLog.split("\n").filter((l) => l.includes(m)).length} lines; first: ${engineLog.split("\n").find((l) => l.includes(m))?.replace(/^ts=\S+ /, "") ?? "none"}`);
await registry.shutdown(); // stops the engine it started, which outlives a plain exit
process.exit(0);
