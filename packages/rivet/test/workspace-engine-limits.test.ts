import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { freePort } from "./engine-port.js";
import { dir, run } from "./workspace-engine.js";

it("the engine rolls back 129 MiB in one transaction, accepts it split, and returns admission on unread, cancelled and idle streams", { timeout: 120_000 }, async () => {
  const script = fileURLToPath(new URL("./engine-limits.ts", import.meta.url));
  const port = await freePort();

  const { stdout } = await run(process.execPath, ["--import", "tsx", script], {
    timeout: 110_000,
    env: { ...process.env, RIVET_ENDPOINT: "", RIVETKIT_STORAGE_PATH: join(dir, "limits"), RIVET_RUN_ENGINE_PORT: String(port), RIVET_RUN_SERVICES: "0" },
  });

  assert.deepEqual(stdout.split("\n").filter((line) => /^(boundary|readers) /.test(line)), [
    'boundary {"rejected":true,"rolledBack":[{"n":0}],"split":[{"n":129}]}',
    'readers {"returned":0,"streaming":201392128,"cancelled":0,"aborted":0,"held":21037056,"stillHeld":21037056,"idle":0}',
  ]);
});
