// What a binding reads of the bytes JavaScript hands it: the engine's own view of a Uint8Array (its
// buffer, offset and length), whatever a caller's code says of it. A `length` the caller defined
// (an own property, a subclass's getter, a getter that changes its answer), an object made with
// Uint8Array.prototype, and a Uint8Array of another realm are each read as the addon reads them,
// asking the engine; each row writes out the addon's answer, which both must give. Run for each
// built binding (binding.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";
import type { Batch } from "../../crates/format-napi/index.js";
import { bindings } from "./binding.js";

// git hash-object of "hi", "x" and "".
const HI = "32f95c0d1244a78b2be1bab8de17906fabb2c4a8";
const X = "c1b0730e0133447badcfd47fd144e254807b06e1";
const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/** `text`'s bytes, with an own `length` of `length`, which the engine does not read. */
const sayingLength = (text: string, length: number) => Object.defineProperty(Buffer.from(text), "length", { value: length });

/** A Uint8Array whose class says its length is 0. */
class Shorter extends Uint8Array {
  override get length() {
    return 0;
  }
}

/** An Error a binding threw: its code, its blame, and its message. */
interface Thrown {
  code: unknown;
  blame: unknown;
  message: string;
}

/** What a call gave. */
type Answer = string | number | boolean | void | number[] | Batch | Thrown | Answer[];

/** What `call` gave, or the code, blame and message of the Error it threw. */
function answerOf(call: () => Answer): Answer {
  try {
    return call();
  } catch (e) {
    if (!(e instanceof Error)) throw e;

    return { code: "code" in e ? e.code : undefined, blame: "blame" in e ? e.blame : undefined, message: e.message };
  }
}

const one = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
const wide = { maxPackBytes: 1 << 20, maxObjectBytes: 1 << 20, maxObjects: 1, maxTotalBytes: 1 << 20, maxBaseBytes: 1 << 20 };
const sharedFault = (name: string) => ({ code: `${name}.shared_buffer`, blame: "host", message: "bytes over a SharedArrayBuffer, which another thread may write, are not read" });

for (const { name, api } of bindings) {
  describe(`${name}: the bytes of a Uint8Array`, () => {
    /** Every row: [case, the call, the addon's answer]. Each call makes its arguments afresh. */
    const rows = (): [string, () => Answer, Answer][] => {
      let asked = 0;
      // Says 2, then 3, then 2: the engine's length is 2.
      const changing = Object.defineProperty(Buffer.from("hi"), "length", { get: () => (asked++ % 2 === 0 ? 2 : 3) });
      const elementsRead: number[] = [];

      const made = Object.create(Uint8Array.prototype, {
        length: { value: 2 },
        0: { get: () => elementsRead.push(0) },
        1: { get: () => elementsRead.push(1) },
      });

      const reader = new api.PackIngest(one, Buffer.alloc(0));

      return [
        ["hi, saying a length of 0", () => api.hashObject("blob", sayingLength("hi", 0)), HI],
        ["x, its class saying a length of 0", () => api.hashObject("blob", new Shorter(Buffer.from("x"))), X],
        [".git, saying a length of 0", () => api.isDotGit(sayingLength(".git", 0)), true],
        [
          "a bad pack, saying a length of 0",
          () => new api.PackIngest(wide, sayingLength("not a pack at all", 0)).step(1),
          { code: "pack.not_a_pack", blame: "input", message: "not a packfile" },
        ],
        ["hi, saying a length of 3", () => api.hashObject("blob", sayingLength("hi", 3)), HI],
        ["hi, saying a length of 1", () => api.hashObject("blob", sayingLength("hi", 1)), HI],
        [
          "hi, saying a length of 1, as a base nobody asked for; the reader answers after",
          () => [answerOf(() => reader.giveBase("blob", sayingLength("hi", 1))), reader.charged(), answerOf(() => reader.close())],
          [{ code: "pack.unasked_base", blame: "host", message: "a base was given when none was asked for" }, 0, undefined],
        ],
        ["hi, saying a length of 2 and then 3", () => api.hashObject("blob", changing), HI],
        [
          "an object made with Uint8Array.prototype: refused, its elements never read",
          () => [answerOf(() => api.hashObject("blob", made)), elementsRead],
          [{ code: "InvalidArg", blame: undefined, message: name === "napi" ? "" : "expected a Uint8Array" }, []],
        ],
        ["x in a Uint8Array of another realm", () => api.hashObject("blob", vm.runInNewContext("new Uint8Array([120])")), X],
        ["a detached Uint8Array", () => api.hashObject("blob", detached()), EMPTY],
        ["hi, in a Uint8Array that follows its buffer's length, the buffer shrunk to it", () => api.hashObject("blob", shrunk(0, undefined, 2)), HI],
        ["a Uint8Array that follows its buffer's length from where the buffer now ends: no bytes", () => api.hashObject("blob", shrunk(2, undefined, 2)), EMPTY],
        [
          "a Uint8Array its buffer's resize left out of bounds: refused, not read as no bytes",
          () => [
            answerOf(() => api.hashObject("blob", shrunk(4, 4, 2))),
            answerOf(() => api.hashObject("blob", shrunk(4, undefined, 2))),
            answerOf(() => new api.PackIngest(one, shrunk(4, 0, 2)).step(1)),
            // From where the buffer still is, to past its end: the engine says its length is 0 too.
            answerOf(() => api.hashObject("blob", shrunk(0, 8, 4))),
            answerOf(() => [...api.pkt(shrunk(2, 6, 4))]),
            answerOf(() => void api.readPush({ lines: 10, bytes: 100 }, shrunk(0, 8, 4))),
            // A kept verdict's text too: not taken for no problem.
            answerOf(() => new api.CheckWalk({ maxBytes: 1 }).kept(Buffer.from("a".repeat(40)), "gitmodules", shrunk(4, 4, 2))),
          ],
          Array.from({ length: 7 }, () => ({ code: "InvalidArg", blame: undefined, message: "a Uint8Array that ends past its buffer" })),
        ],
        ["a Uint8Array of another realm over a SharedArrayBuffer", () => api.hashObject("blob", vm.runInNewContext("new Uint8Array(new SharedArrayBuffer(1))")), sharedFault(name)],
        [
          "a SharedArrayBuffer made to look like an ArrayBuffer",
          () => api.hashObject("blob", new Uint8Array(Object.setPrototypeOf(new SharedArrayBuffer(1), ArrayBuffer.prototype))),
          sharedFault(name),
        ],
      ];
    };

    test("each is read as the engine holds it, as the addon reads it", () => {
      const cases = rows();

      assert.deepEqual(
        cases.map(([what, call]) => [what, answerOf(call)]),
        cases.map(([what, , addon]) => [what, addon]),
      );
    });

    // Before the loader read them, an exception thrown in the WebAssembly binding's glue crossed
    // the Rust's frames: each such call left the instance's table of JavaScript values a few slots
    // fuller, until it trapped in another call after about 512, and one row trapped at once; a
    // trap throws away every reader of the instance.
    test("a thousand rounds of them leave the binding as it was: a reader made before reads its pack after", () => {
      const kept = new api.PackIngest(one, Buffer.alloc(0));

      for (let round = 0; round < 1000; round++) for (const [, call] of rows()) answerOf(call);

      assert.deepEqual([api.hashObject("blob", Buffer.from("x")), kept.step(1)], [X, { objects: [], next: { done: 0 } }]);
    });
  });
}

/**
 * A Uint8Array from `offset`, of `length` bytes or to the buffer's end, over a resizable buffer of
 * 8 bytes that begins "hi" and was then resized to `to` bytes.
 */
function shrunk(offset: number, length: number | undefined, to: number): Uint8Array {
  const buffer = new ArrayBuffer(8, { maxByteLength: 8 });

  new Uint8Array(buffer).set(Buffer.from("hi"));

  const bytes = new Uint8Array(buffer, offset, length);

  buffer.resize(to);

  return bytes;
}

/** A Uint8Array whose buffer was transferred away: its length is 0. */
function detached(): Uint8Array {
  const bytes = new Uint8Array(4);

  bytes.buffer.transfer();

  return bytes;
}
