// Part 1, an engine that answers /health with 200 and every other route with 503: a child process
// awaits registry.startAndWait() pointed at it, with a handler for both outcomes, and reports which
// ran. Part 2, the embedded engine: a child starts a registry, makes one client call (or none),
// awaits registry.shutdown(), and the parent times how long the child lives after shutdown resolved;
// a child still alive 1 s after shutdown prints process.getActiveResourcesInfo().
// Usage: node 08-serve-failure-and-shutdown.mjs
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";

const SELF = new URL(import.meta.url).pathname;
const cell = actor({ actions: { ping: () => 1 } });

if (process.argv[2] === "start") {
  const registry = setup({ use: { cell }, endpoint: process.argv[3], noWelcome: true });

  await registry.startAndWait().then(() => console.log("HANDLER resolved"), (e) => console.log(`HANDLER rejected: ${String(e.message).slice(0, 100)}`));
  console.log("SURVIVED");
  setTimeout(() => {
    console.log("SURVIVED 40 s after its handler");
    process.exit(0);
  }, 40_000);
}

if (process.argv[2] === "shutdown") {
  const registry = setup({ use: { cell }, noWelcome: true });

  await registry.startAndWait();

  const client = createClient("http://127.0.0.1:6420");

  if (process.argv[3] === "call") await client.cell.getOrCreate(["x"]).ping();

  await client.dispose();

  await registry.shutdown();
  console.log("SHUTDOWN");
  setTimeout(() => console.log(`RESOURCES ${process.getActiveResourcesInfo().join(",")}`), 1000).unref();
}

if (process.argv[2] === undefined) {
  const child = (args, limitMs) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SELF, ...args], { stdio: ["ignore", "pipe", "ignore"] });
    const t0 = performance.now();
    let out = "";
    let shutdownAt = null;
    const timer = setTimeout(() => p.kill("SIGKILL"), limitMs);

    p.stdout.on("data", (d) => {
      out += d;

      if (shutdownAt === null && out.includes("SHUTDOWN")) shutdownAt = performance.now();
    });
    p.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, ms: Math.round(performance.now() - t0), afterShutdown: shutdownAt === null ? null : Math.round(performance.now() - shutdownAt), lines: out.split("\n").filter((l) => /^(HANDLER|SURVIVED|SHUTDOWN)/.test(l)) });
    });
  });

  const stub = createServer((req, res) => res.writeHead(req.url === "/health" ? 200 : 503).end(req.url === "/health" ? "ok" : "unavailable"));

  await new Promise((r) => stub.listen(0, "127.0.0.1", r));

  const failed = await child(["start", `http://127.0.0.1:${stub.address().port}`], 120_000);

  console.log(`engine answers /health, fails the rest: child exited ${failed.code ?? failed.signal} after ${failed.ms} ms; its lines: ${JSON.stringify(failed.lines)}`);
  stub.close();

  for (const mode of ["none", "none", "none", "none", "none", "call", "call", "call"]) {
    const r = await child(["shutdown", mode], 60_000);
    const resources = /RESOURCES (.*)/.exec(r.out)?.[1];

    console.log(`shutdown, ${mode === "call" ? "after one client call, client disposed" : "a client made and disposed, no call"}: ${r.signal === "SIGKILL" ? `still running ${r.afterShutdown} ms after shutdown resolved, killed` : `exited ${r.afterShutdown} ms after shutdown resolved`}${resources === undefined ? "" : `; active resources 1 s after shutdown: ${resources || "none"}`}`);
  }
}
