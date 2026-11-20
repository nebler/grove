// What the WebAssembly binding does, and does not, hold against code that redefines a global or a
// built-in the glue uses as a call runs (src/lib.rs, "the JavaScript it calls"): an exception one
// throws crosses the Rust frames without unwinding them, so a reader whose method it crossed stays
// borrowed, and answers `wasm.busy` for good, though the process lives on; a string the glue
// makes with a redefined built-in is what the call answers; but a redefined `length` getter does
// not size a copy. Each in a child Node, so that the redefined global touches nothing else.
// Skipped, saying so, until scripts/build-wasm.sh has built the binding.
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

// The same of a request's body, which the loader hands on as far as the bound reaches: a getter
// that lies about the length of the loader's own view traps before the core reads it, so the
// counter is never written. The addon reads the engine's length and reads the push (run on
// 2026-11-20).
test("a %TypedArray%.prototype length getter redefined after load that lies traps a reading of a request too, which writes nothing into its counter: never a wrong reading", { skip }, () => {
  const script = `
    const wasm = await import(${JSON.stringify(new URL("../index.js", import.meta.url).href)});
    const TypedArray = Object.getPrototypeOf(Uint8Array.prototype);
    const real = Object.getOwnPropertyDescriptor(TypedArray, "length");
    const pkt = (s) => Buffer.concat([Buffer.from((s.length + 4).toString(16).padStart(4, "0")), Buffer.from(s)]);
    const body = Buffer.concat([pkt("0".repeat(40) + " " + "a".repeat(40) + " refs/heads/x\\n"), Buffer.from("0000")]);
    const bound = { lines: 10, bytes: 1000 };
    const counted = new Float64Array([-1, -1]);
    const seen = [];

    Object.defineProperty(TypedArray, "length", { ...real, get: () => 7 });

    try {
      seen.push(wasm.readPush(bound, body, counted).end);
    } catch (e) {
      seen.push(e.code ?? e.message);
    } finally {
      Object.defineProperty(TypedArray, "length", real);
    }

    seen.push([...counted], wasm.readPush(bound, body, counted).end, [...counted]);
    console.log(JSON.stringify(seen));
  `;

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

  assert.deepEqual([child.status, child.stdout.trim()], [0, JSON.stringify(["wasm.trap", [-1, -1], 103, [2, 103]])]);
});

// What the binding does not hold against: the glue makes each string it answers with from the
// module's memory with TextDecoder.prototype.decode, looked up at each call, so a decode redefined
// after load is the answer. The addon makes its strings with napi, and answers
// c1b0730e0133447badcfd47fd144e254807b06e1 all the same (run on 2026-11-20).
test("a TextDecoder.prototype.decode redefined after load is what hashObject answers: the binding does not hold its answers against a redefined built-in", { skip }, () => {
  const script = `
    const wasm = await import(${JSON.stringify(new URL("../index.js", import.meta.url).href)});
    const real = TextDecoder.prototype.decode;

    TextDecoder.prototype.decode = () => "0".repeat(40);

    const forged = wasm.hashObject("blob", new TextEncoder().encode("x"));

    TextDecoder.prototype.decode = real;
    console.log(JSON.stringify([forged, wasm.hashObject("blob", new TextEncoder().encode("x"))]));
  `;

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

  assert.deepEqual([child.status, child.stdout.trim()], [0, JSON.stringify(["0".repeat(40), "c1b0730e0133447badcfd47fd144e254807b06e1"])]);
});
