// What the WebAssembly binding does not hold against code that redefines a global the glue looks
// up at each call (src/lib.rs, "what holds against redefined globals"): an exception that global
// throws crosses the Rust frames without unwinding them, so a reader whose method it crossed stays
// borrowed, and answers `wasm.busy` for good, though the process lives on. In a child Node, so
// that the redefined global touches nothing else. Skipped, saying so, until scripts/build-wasm.sh
// has built the binding.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";

const built = existsSync(new URL("../pkg/grove_format_wasm_bg.wasm", import.meta.url));
const skip = built ? false : "the WebAssembly binding is not built: run scripts/build-wasm.sh";

test("a global Object that throws as a step makes its batch crosses the step's frames: the reader stays busy for good, and Node lives on", { skip }, () => {
  const script = `
    const wasm = await import(${JSON.stringify(new URL("../index.js", import.meta.url).href)});
    const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
    // An empty pack: its step makes a batch of no objects, { objects: [], next: { done: 0 } }.
    const reader = new wasm.PackIngest(limits, new Uint8Array(0));
    const real = globalThis.Object;
    const seen = [];

    globalThis.Object = function () {
      throw new Error("from Object");
    };

    try {
      reader.step(1);
      seen.push("nothing thrown");
    } catch (e) {
      seen.push(e.message);
    } finally {
      globalThis.Object = real;
    }

    for (const call of [() => reader.step(1), () => reader.charged()]) {
      try {
        call();
        seen.push("nothing thrown");
      } catch (e) {
        seen.push(e.code);
      }
    }

    console.log(JSON.stringify(seen));
  `;

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

  assert.deepEqual([child.status, child.stdout.trim()], [0, JSON.stringify(["from Object", "wasm.busy", "wasm.busy"])]);
});
