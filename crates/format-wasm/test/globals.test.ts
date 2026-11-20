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

// The loader reads a byte array's length once, with the engine's getter it captured, and the Rust
// sizes its copy by that number; js-sys's copy_to reads `length` again, through the prototype, and
// panics if the two differ, a trap the loader throws the instance away for. So a getter that lies
// is a trap, never a wrong id. The addon reads the engine's own length and gives the id of `hi`,
// 32f95c0d1244a78b2be1bab8de17906fabb2c4a8, for each of the three (run on 2026-11-20).
test("a %TypedArray%.prototype length getter redefined after load that lies traps, and one that throws on its second read is not read twice: never a wrong id", { skip }, () => {
  const script = `
    const wasm = await import(${JSON.stringify(new URL("../index.js", import.meta.url).href)});
    const TypedArray = Object.getPrototypeOf(Uint8Array.prototype);
    const real = Object.getOwnPropertyDescriptor(TypedArray, "length");
    let reads = 0;
    const getters = [
      () => 5,
      () => 1,
      function () {
        reads += 1;

        if (reads > 1) throw new Error("read twice");

        return real.get.call(this);
      },
    ];
    const seen = [];

    for (const get of getters) {
      Object.defineProperty(TypedArray, "length", { ...real, get });

      try {
        seen.push(wasm.hashObject("blob", new TextEncoder().encode("hi")));
      } catch (e) {
        seen.push(e.code ?? e.message);
      } finally {
        Object.defineProperty(TypedArray, "length", real);
      }
    }

    seen.push(wasm.hashObject("blob", new TextEncoder().encode("hi")));
    console.log(JSON.stringify(seen));
  `;

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  const hi = "32f95c0d1244a78b2be1bab8de17906fabb2c4a8";

  assert.deepEqual([child.status, child.stdout.trim()], [0, JSON.stringify(["wasm.trap", "wasm.trap", hi, hi])]);
});
