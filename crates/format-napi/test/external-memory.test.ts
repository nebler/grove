// What only the addon can do of what a reader holds: tell V8 of its copy of the pack
// (napi_adjust_external_memory), so that a reader JavaScript forgets is collected under the
// pressure of what it holds. The WebAssembly binding has no such call (its memory test,
// crates/format-wasm/test/memory.test.ts, says what holds there). Skipped, saying so, until
// scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import type { PackLimits } from "../index.js";
import { bigPack } from "../../../test/bindings/packs.js";

const built = existsSync(new URL("../grove-format.node", import.meta.url));
const addon = built ? await import("../index.js") : undefined;
const skip = built ? false : "the addon is not built: run scripts/build-addon.sh";

const MAX = Number.MAX_SAFE_INTEGER;
const WIDE: PackLimits = { maxPackBytes: MAX, maxObjectBytes: MAX, maxObjects: 2 ** 32 - 1, maxTotalBytes: MAX, maxBaseBytes: MAX };

const rss = () => process.memoryUsage().rss;

// V8 is told of each copy, and collects readers under that pressure; no statistic Node gives
// shows the amount told. Without it, the 40 copies wait (1,047 MiB at the peak, measured); with
// it, 97 MiB. The bound is 2 times under the one.
test("tells V8 of the copy it holds: 40 readers JavaScript forgets without reading or closing them peak under 512 MiB", { skip }, async () => {
  if (!addon) return;

  const pack = bigPack(false);
  const start = rss();
  let peak = 0;

  for (let i = 0; i < 40; i++) {
    new addon.PackIngest(WIDE, pack);
    await new Promise(setImmediate);
    peak = Math.max(peak, rss() - start);
  }

  assert.ok(peak < 512 << 20, `${peak >> 20} MiB more at the peak`);
});
