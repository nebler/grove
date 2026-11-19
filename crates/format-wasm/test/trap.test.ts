// What the loader does with a WebAssembly instance that traps, in the test build (feature
// `trapping`, scripts/build-wasm.sh --trapping), whose one more export, `trap`, panics: on
// wasm32-unknown-unknown a panic is a trap, after which the instance's memory may be in any
// state. Skipped, saying so, until that build exists.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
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

test("a trap throws wasm.trap; every object of that instance throws wasm.dead from then on, charged too; the next export gets a fresh instance", { skip }, async () => {
  if (!built) return;

  const { api, trap } = await trapping();
  const limits = { maxPackBytes: api.MAX_SIZE, maxObjectBytes: api.MAX_SIZE, maxObjects: 1, maxTotalBytes: api.MAX_SIZE, maxBaseBytes: api.MAX_SIZE };
  const old = new api.PackIngest(limits, pack);

  assert.deepEqual(thrown(trap), trapped);
  assert.deepEqual(
    [() => old.step(1), () => old.giveBase("blob", blob), () => old.noBase(), () => old.charged(), () => old.close()].map(thrown),
    Array.from({ length: 5 }, () => dead),
  );

  // A fresh instance: an export and a new reader work, and the old reader stays dead.
  const reader = new api.PackIngest(limits, pack);

  assert.equal(api.hashObject("blob", blob), blobId);
  assert.deepEqual(reader.step(api.MAX_SIZE).objects.map((o) => o.id), [blobId]);
  assert.deepEqual(thrown(() => old.charged()), dead);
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
