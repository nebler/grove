// What the loader does with a WebAssembly instance that traps, in the test build (feature
// `trapping`, scripts/build-wasm.sh --trapping), whose one more export, `trap`, panics: on
// wasm32-unknown-unknown a panic is a trap, after which the instance's memory may be in any
// state. Skipped, saying so, until that build exists.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import type { PushCommand } from "../index.js";
import { type Glue, bind } from "../instance.js";
import { entryHead, packOf } from "../../../test/bindings/packs.js";

/** The glue of the test build: its one export the interface lacks. */
interface Trapping extends Glue {
  trap(): void;
}

const dir = new URL("../pkg-trapping/", import.meta.url);
const built = existsSync(new URL("grove_format_wasm_bg.wasm", dir));
const skip = built ? false : "the trapping build is absent: run scripts/build-wasm.sh --trapping";

/** The binding over a fresh load of the test build's glue, and its `trap` run as an export is. */
async function trapping() {
  // A query of its own, so that each test has a glue module, and an instance, of its own.
  const glue: Trapping = await import(`${new URL("grove_format_wasm.js", dir).href}?${Math.random()}`);
  const bound = bind(glue, readFileSync(new URL("grove_format_wasm_bg.wasm", dir)));

  return { ...bound, trap: () => bound.fresh(() => glue.trap()) };
}

/** The code, blame, isLimit and message of what `call` throws. */
function thrown(call: () => void) {
  try {
    call();

    return "nothing thrown";
  } catch (e) {
    if (!(e instanceof Error) || !("code" in e) || !("blame" in e) || !("isLimit" in e)) throw e;

    return { code: e.code, blame: e.blame, isLimit: e.isLimit, message: e.message };
  }
}

const blob = Buffer.from("x\n");
const pack = packOf([[entryHead(3, blob.length), deflateSync(blob)]]);
const blobId = "587be6b4c3f93f93c489c0111bba5596147a26cb";
const trapped = { code: "wasm.trap", blame: "host", isLimit: false, message: "the WebAssembly instance trapped (unreachable), and is thrown away" };
const dead = { code: "wasm.dead", blame: "host", isLimit: false, message: "this was made by a WebAssembly instance that trapped, which was thrown away" };

test("a trap throws wasm.trap; every object of that instance throws wasm.dead from then on, whatever it is given, and charged says what it said before; the next export gets a fresh instance", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const limits = { maxPackBytes: api.MAX_SIZE, maxObjectBytes: api.MAX_SIZE, maxObjects: 1, maxTotalBytes: api.MAX_SIZE, maxBaseBytes: api.MAX_SIZE };
  const old = new api.PackIngest(limits, pack);
  // Its first pass charged the blob's 2 bytes.
  const before = old.charged();

  assert.deepEqual(thrown(trap), trapped);
  assert.deepEqual(
    [
      () => old.step(1),
      () => old.giveBase("blob", blob),
      // A dead reader says so before it looks at what it is given.
      () => old.giveBase("blob", new Uint8Array(new SharedArrayBuffer(1))),
      () => old.noBase(),
      () => old.close(),
    ].map(thrown),
    Array.from({ length: 5 }, () => dead),
  );
  assert.deepEqual([before, old.charged()], [2, 2]);

  // A fresh instance: an export and a new reader work, and the old reader stays dead.
  const reader = new api.PackIngest(limits, pack);

  assert.equal(api.hashObject("blob", blob), blobId);
  assert.deepEqual(reader.step(api.MAX_SIZE).objects.map((o) => o.id), [blobId]);
  assert.deepEqual([thrown(() => old.step(1)), old.charged()], [dead, 2]);
});

test("a call during which a nested call (from a setter it ran) trapped throws wasm.dead when it ends, and the next export gets a fresh instance", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
  // An empty pack: its step sets `done` on the batch's `next`, and a setter on Object.prototype runs.
  const reader = new api.PackIngest(limits, Buffer.alloc(0));
  let nested: ReturnType<typeof thrown> | "not called" = "not called";

  Object.defineProperty(Object.prototype, "done", {
    configurable: true,
    set(value: number) {
      nested = thrown(trap);
      Object.defineProperty(this, "done", { value, enumerable: true, writable: true, configurable: true });
    },
  });

  try {
    assert.deepEqual(thrown(() => reader.step(1)), dead);
  } finally {
    Reflect.deleteProperty(Object.prototype, "done");
  }

  assert.deepEqual(nested, trapped);
  assert.equal(api.hashObject("blob", blob), blobId);
});

test("a reading of a request whose result's making ran a call that trapped throws wasm.dead, and its counter holds what the core counted", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const pkt = (s: string) => Buffer.concat([Buffer.from((s.length + 4).toString(16).padStart(4, "0")), Buffer.from(s)]);
  const body = Buffer.concat([pkt(`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/x\n`), Buffer.from("0000")]);
  const counted = new Float64Array([Number.NaN, Number.NaN]);
  let nested: ReturnType<typeof thrown> | "not called" = "not called";

  Object.defineProperty(Object.prototype, "commands", {
    configurable: true,
    set(value: PushCommand[]) {
      nested = thrown(trap);
      Object.defineProperty(this, "commands", { value, enumerable: true, writable: true, configurable: true });
    },
  });

  try {
    assert.deepEqual(thrown(() => api.readPush({ lines: 10, bytes: 1000 }, body, counted)), dead);
  } finally {
    Reflect.deleteProperty(Object.prototype, "commands");
  }

  assert.deepEqual([nested, [...counted], api.readPush({ lines: 10, bytes: 1000 }, body).end], [trapped, [2, 103], 103]);
});

test("the fresh instance is a new one: its memory is what a new instance starts with, not what the dead one had grown to", { skip }, async () => {
  if (!built) return;

  const { api, trap, memoryBytes } = await trapping();

  // What a new instance holds after one small call.
  api.hashObject("blob", blob);

  const start = memoryBytes();

  // 16 MiB hashed: the instance grows to hold the copy, and keeps that memory.
  api.hashObject("blob", Buffer.alloc(16 << 20));

  const grown = memoryBytes();

  thrown(trap);
  api.hashObject("blob", blob);

  assert.deepEqual([grown >= start + (16 << 20), memoryBytes()], [true, start]);
});

// wasm-bindgen's glue frees a collected reader from a FinalizationRegistry, which calls into the
// instance current when the reader was made unless the glue's instance id has moved on since; it
// moves on only when the instance is replaced. In a child Node with --expose-gc, whose every
// WebAssembly.Instance is wrapped so that each call of an export is counted by instance.
test("from the moment the call that trapped returns, nothing calls into the dead instance: a reader collected before the next call is not freed in it", { skip }, () => {
  if (!built) return;

  const script = `
    import { readFileSync } from "node:fs";

    const Real = WebAssembly.Instance;
    const calls = [];
    let made = 0;

    WebAssembly.Instance = function (module, imports) {
      const instance = new Real(module, imports);
      const id = made++;
      const exports = {};

      for (const [key, value] of Object.entries(instance.exports)) {
        exports[key] = typeof value === "function" ? (...args) => (calls.push(id + " " + key), value(...args)) : value;
      }

      return { exports };
    };

    const glue = await import(${JSON.stringify(new URL("grove_format_wasm.js", dir).href)});
    const { bind } = await import(${JSON.stringify(new URL("../instance.js", import.meta.url).href)});
    const { api, fresh } = bind(glue, readFileSync(new URL(${JSON.stringify(new URL("grove_format_wasm_bg.wasm", dir).href)})));
    const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
    let collected = false;
    const seen = new FinalizationRegistry(() => { collected = true; });

    // Made and forgotten in instance 0.
    (() => seen.register(new api.PackIngest(limits, Buffer.alloc(0)), "reader"))();

    try {
      fresh(() => glue.trap());
    } catch {}

    const trapped = calls.length;

    for (let round = 0; round < 4 && !collected; round++) {
      globalThis.gc();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    console.log(JSON.stringify({ collected, after: calls.slice(trapped).filter((call) => call.startsWith("0 ")) }));
  `;

  const child = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], { encoding: "utf8" });

  assert.deepEqual([child.status, child.stdout.trim(), child.stderr], [0, JSON.stringify({ collected: true, after: [] }), ""]);
});

// The glue keeps one instance whatever binds it (its initSync returns the one it has), so the
// binding is kept with the glue: a second bind of one glue returns the binding the first made, and
// a trap through either is seen by both.
test("binding one glue twice gives one binding: a trap through either makes the other's readers dead, and a nested trap through one ends the other's call with wasm.dead", { skip }, async () => {
  if (!built) return;

  const glue: Trapping = await import(`${new URL("grove_format_wasm.js", dir).href}?${Math.random()}`);
  const module = readFileSync(new URL("grove_format_wasm_bg.wasm", dir));
  const a = bind(glue, module);
  const b = bind(glue, module);
  const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };

  // A reader of A, a trap through B.
  const old = new a.api.PackIngest(limits, pack);
  const before = old.charged();

  assert.deepEqual(thrown(() => b.fresh(() => glue.trap())), trapped);
  assert.deepEqual([thrown(() => old.step(1)), before, old.charged()], [dead, 2, 2]);

  // B's step runs a setter, which traps through A: B's call ends with wasm.dead, and both go on
  // with a fresh instance.
  const reader = new b.api.PackIngest(limits, Buffer.alloc(0));
  let nested: ReturnType<typeof thrown> | "not called" = "not called";

  Object.defineProperty(Object.prototype, "done", {
    configurable: true,
    set(value: number) {
      nested = thrown(() => a.fresh(() => glue.trap()));
      Object.defineProperty(this, "done", { value, enumerable: true, writable: true, configurable: true });
    },
  });

  try {
    assert.deepEqual(thrown(() => reader.step(1)), dead);
  } finally {
    Reflect.deleteProperty(Object.prototype, "done");
  }

  assert.deepEqual([nested, a === b, a.api.hashObject("blob", blob), b.api.hashObject("blob", blob)], [trapped, true, blobId, blobId]);
});

// The Rust marks a call's error as a caller's (src/exports.rs, CALLER_ERROR_AT) and every export
// clears the mark as it is entered, so a mark left by one call does not make the next call's trap
// a caller's error.
test("a trap right after a call returned a setter's own WebAssembly.RuntimeError is still a trap", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
  const reader = new api.PackIngest(limits, Buffer.alloc(0));
  const own = new WebAssembly.RuntimeError("a setter's own");
  let caughtOwn = false;

  Object.defineProperty(Object.prototype, "done", {
    configurable: true,
    set() {
      throw own;
    },
  });

  try {
    reader.step(1);
  } catch (e) {
    caughtOwn = e === own;
  } finally {
    Reflect.deleteProperty(Object.prototype, "done");
  }

  assert.deepEqual([caughtOwn, thrown(trap), thrown(() => reader.step(1))], [true, trapped, dead]);
});

// A new call has made nothing in the dead instance: it is refused for the call still running.
test("a new export called after a trap while a call into that instance still runs throws wasm.dead in words of its own, and works once that call returns", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
  const reader = new api.PackIngest(limits, Buffer.alloc(0));
  let during: ReturnType<typeof thrown> | "not called" = "not called";

  Object.defineProperty(Object.prototype, "done", {
    configurable: true,
    set(value: number) {
      thrown(trap);
      during = thrown(() => api.hashObject("blob", blob));
      Object.defineProperty(this, "done", { value, enumerable: true, writable: true, configurable: true });
    },
  });

  try {
    assert.deepEqual(thrown(() => reader.step(1)), dead);
  } finally {
    Reflect.deleteProperty(Object.prototype, "done");
  }

  assert.deepEqual(
    [during, api.hashObject("blob", blob)],
    [{ code: "wasm.dead", blame: "host", isLimit: false, message: "the WebAssembly instance trapped in a call that is still running, and is replaced when that call returns" }, blobId],
  );
});

// The trap left the Rust's count of open calls one too high, so the mark of a caller's error is not
// read for an instance already dead: its memory says nothing the loader can use.
test("a call whose nested call trapped throws wasm.dead even if its setter then throws a WebAssembly.RuntimeError of its own", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
  const reader = new api.PackIngest(limits, Buffer.alloc(0));
  const kept = new api.PackIngest(limits, Buffer.alloc(0));
  let nested: ReturnType<typeof thrown> | "not called" = "not called";

  Object.defineProperty(Object.prototype, "done", {
    configurable: true,
    set() {
      nested = thrown(trap);

      throw new WebAssembly.RuntimeError("a setter's own");
    },
  });

  try {
    assert.deepEqual(thrown(() => reader.step(1)), dead);
  } finally {
    Reflect.deleteProperty(Object.prototype, "done");
  }

  assert.deepEqual([nested, thrown(() => kept.step(1)), api.hashObject("blob", blob)], [trapped, dead, blobId]);
});

// The loader tells a WebAssembly.RuntimeError by the prototype it captured when it was imported,
// not by `instanceof`, which asks a Symbol.hasInstance that code in the process can define.
test("a trap is a trap whatever WebAssembly.RuntimeError's Symbol.hasInstance says by then", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
  const old = new api.PackIngest(limits, Buffer.alloc(0));
  let seen: ReturnType<typeof thrown>;

  Object.defineProperty(WebAssembly.RuntimeError, Symbol.hasInstance, { configurable: true, value: () => false });

  try {
    seen = thrown(trap);
  } finally {
    Reflect.deleteProperty(WebAssembly.RuntimeError, Symbol.hasInstance);
  }

  assert.deepEqual([seen, thrown(() => old.step(1)), api.hashObject("blob", blob)], [trapped, dead, blobId]);
});

// A glue whose reset throws while `failing` is set, as wasm-bindgen's does when no memory is left
// for another instance.
test("when a fresh instance cannot be made, the next export says so, not that a call is still running, and the one after gets a fresh instance", { skip }, async () => {
  if (!built) return;

  const real: Trapping = await import(`${new URL("grove_format_wasm.js", dir).href}?${Math.random()}`);
  let failing = true;

  const glue: Trapping = {
    ...real,
    __wbg_reset_state() {
      if (failing) throw new RangeError("no memory for an instance");

      real.__wbg_reset_state();
    },
  };

  const { api, fresh } = bind(glue, readFileSync(new URL("grove_format_wasm_bg.wasm", dir)));

  assert.deepEqual(thrown(() => fresh(() => glue.trap())), trapped);
  assert.deepEqual(thrown(() => api.hashObject("blob", blob)), {
    code: "wasm.dead",
    blame: "host",
    isLimit: false,
    message: "the WebAssembly instance trapped, and a fresh one could not be made: the next call tries again",
  });

  failing = false;

  assert.equal(api.hashObject("blob", blob), blobId);
});
