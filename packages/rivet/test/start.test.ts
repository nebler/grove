import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWorkspaceRegistry } from "../src/registry.js";
import { engineCaps } from "../src/start.js";

const START = fileURLToPath(new URL("../src/start.ts", import.meta.url));
const EXIT_MS = 30_000;

async function run(script: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...env } });
  let out = "";

  child.stdout.on("data", (d: Buffer) => (out += d.toString()));

  const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_MS);
  const [code] = await once(child, "exit");

  clearTimeout(timer);

  return { code, out };
}

it("a start with no engine to use rejects with a ConfigError before it starts anything, and the process then exits on its own", async () => {
  const { code, out } = await run(`
    const { ConfigError, startGrove } = await import(${JSON.stringify(START)});
    await startGrove(undefined, 0, "127.0.0.1").then(
      async (grove) => { console.log("started"); await grove.close(); },
      (e) => console.log(e instanceof ConfigError ? "ConfigError" : "other: " + e.message),
    );
  `, { NODE_ENV: "production", RIVET_ENDPOINT: "" });

  assert.deepEqual({ code, out: out.trim() }, { code: 0, out: "ConfigError" });
});

it("the embedded engine gets two arenas on small Linux hosts and honors independent cache and allocator overrides", () => {
  const block = { RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES: "33554432" };
  const allocator = { _RJEM_MALLOC_CONF: "dirty_decay_ms:500,muzzy_decay_ms:0,narenas:2" };

  assert.deepEqual([
    engineCaps({}, "linux", 4),
    engineCaps({ GROVE_ENGINE_DEFAULTS: "0" }, "linux", 1),
    engineCaps({ _RJEM_MALLOC_CONF: "narenas:8" }, "linux", 2),
    engineCaps({ RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES: "1048576" }, "linux", 4),
    engineCaps({ GROVE_ENGINE_DEFAULTS: "1" }, "linux", 4),
    engineCaps({}, "linux", 8),
    engineCaps({}, "darwin", 4),
  ], [{ ...block, ...allocator }, { ...block, ...allocator }, block, allocator, {}, block, block]);
});

it("large Linux hosts can opt into two engine arenas without overriding the operator's allocator settings", () => {
  const block = { RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES: "33554432" };
  const small = { ...block, _RJEM_MALLOC_CONF: "dirty_decay_ms:500,muzzy_decay_ms:0,narenas:2" };
  const engine = { GROVE_LOW_MEMORY: "engine" };

  assert.deepEqual([
    engineCaps(engine, "linux", 8),
    engineCaps(engine, "linux", 12),
    engineCaps({ ...engine, _RJEM_MALLOC_CONF: "" }, "linux", 12),
    engineCaps({ ...engine, _RJEM_MALLOC_CONF: "narenas:4" }, "linux", 8),
    engineCaps({ ...engine, GROVE_ENGINE_DEFAULTS: "1" }, "linux", 12),
    engineCaps({ GROVE_LOW_MEMORY: "pager" }, "linux", 8),
    engineCaps({ GROVE_LOW_MEMORY: "1" }, "linux", 8),
    engineCaps(engine, "darwin", 12),
  ], [small, small, block, block, {}, block, block, block]);
});

it("the demo's registry runs only the workspace actor", () => {
  const registry = createWorkspaceRegistry("http://127.0.0.1:6420");

  assert.deepEqual(Object.keys(registry.parseConfig().use), ["workspace"]);
});
