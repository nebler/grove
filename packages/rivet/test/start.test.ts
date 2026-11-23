import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const START = fileURLToPath(new URL("../src/start.ts", import.meta.url));
const EXIT_MS = 60_000;

async function run(script: string): Promise<{ code: number | null; out: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, RIVET_ENDPOINT: "" } });
  let out = "";

  child.stdout.on("data", (d: Buffer) => (out += d.toString()));

  const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_MS);
  const [code] = await once(child, "exit");

  clearTimeout(timer);

  return { code, out };
}

it("a start against an engine nobody answers rejects, and leaves nothing open that keeps the process alive", async () => {
  const { code, out } = await run(`
    const { startGrove } = await import(${JSON.stringify(START)});
    await startGrove("http://127.0.0.1:1", 0, "127.0.0.1").then(
      async (grove) => { console.log("started"); await grove.close(); },
      () => console.log("rejected"),
    );
  `);

  assert.deepEqual({ code, out: out.trim() }, { code: 0, out: "rejected" });
});
