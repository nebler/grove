import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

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
