import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";
import type { Batch } from "../../crates/format-napi/index.js";
import { api } from "./binding.js";

const HI = "32f95c0d1244a78b2be1bab8de17906fabb2c4a8";
const X = "c1b0730e0133447badcfd47fd144e254807b06e1";
const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

const sayingLength = (text: string, length: number) => Object.defineProperty(Buffer.from(text), "length", { value: length });

class Shorter extends Uint8Array {
  override get length() {
    return 0;
  }
}

interface Thrown {
  code: unknown;
  blame: unknown;
  message: string;
}

type Answer = string | number | boolean | void | number[] | Batch | Thrown | Answer[];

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
const sharedFault = { code: "napi.shared_buffer", blame: "host", message: "bytes over a SharedArrayBuffer, which another thread may write, are not read" };

describe("napi: the bytes of a Uint8Array", () => {
    const rows = (): [string, () => Answer, Answer][] => {
      let asked = 0;
      const changing = Object.defineProperty(Buffer.from("hi"), "length", { get: () => (asked++ % 2 === 0 ? 2 : 3) });
      const elementsRead: number[] = [];

      const made = Object.create(Uint8Array.prototype, {
        length: { value: 2 },
        0: { get: () => elementsRead.push(0) },
        1: { get: () => elementsRead.push(1) },
      });

      const reader = new api.PackIngest(one, Buffer.alloc(0));
      const firstStep = (limits: typeof one, bytes: Uint8Array) => new api.PackIngest(limits, bytes).step(bytes, 1);

      return [
        ["hi, saying a length of 0", () => api.hashObject("blob", sayingLength("hi", 0)), HI],
        ["x, its class saying a length of 0", () => api.hashObject("blob", new Shorter(Buffer.from("x"))), X],
        [".git, saying a length of 0", () => api.isDotGit(sayingLength(".git", 0)), true],
        [
          "a bad pack, saying a length of 0",
          () => firstStep(wide, sayingLength("not a pack at all", 0)),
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
          [{ code: "InvalidArg", blame: undefined, message: "" }, []],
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
            answerOf(() => firstStep(one, shrunk(4, 0, 2))),
            answerOf(() => api.hashObject("blob", shrunk(0, 8, 4))),
            answerOf(() => [...api.pkt(shrunk(2, 6, 4))]),
            answerOf(() => void api.readPush({ lines: 10, bytes: 100 }, shrunk(0, 8, 4))),
            answerOf(() => new api.CheckWalk({ maxBytes: 1 }).kept(Buffer.from("a".repeat(40)), "gitmodules", shrunk(4, 4, 2))),
          ],
          Array.from({ length: 7 }, () => ({ code: "InvalidArg", blame: undefined, message: "a Uint8Array that ends past its buffer" })),
        ],
        ["a Uint8Array of another realm over a SharedArrayBuffer", () => api.hashObject("blob", vm.runInNewContext("new Uint8Array(new SharedArrayBuffer(1))")), sharedFault],
        [
          "a SharedArrayBuffer made to look like an ArrayBuffer",
          () => api.hashObject("blob", new Uint8Array(Object.setPrototypeOf(new SharedArrayBuffer(1), ArrayBuffer.prototype))),
          sharedFault,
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

    const getterCases: [string, (bytes: Uint8Array, read: (value: number) => number) => void][] = [
      ["readPush", (bytes, read) => void api.readPush({ lines: 10, get bytes() { return read(100); } }, bytes)],
      ["readFetchV1", (bytes, read) => void api.readFetchV1({ lines: 10, get bytes() { return read(100); } }, bytes)],
      ["readFetchV2", (bytes, read) => void api.readFetchV2({ lines: 10, get bytes() { return read(100); } }, bytes)],
      ["refsWanted", (bytes, read) => void api.refsWanted({ lines: 10, get bytes() { return read(100); } }, Buffer.from("0014command=ls-refs\n0000"), bytes)],
      ["PackIngest", (bytes, read) => new api.PackIngest({ ...wide, get maxPackBytes() { return read(wide.maxPackBytes); } }, bytes).close()],
      ["ReachWalk", (bytes, read) => new api.ReachWalk({ get maxBytes() { return read(100); } }, bytes, "everything").close()],
      ["SelectWalk wants", (bytes, read) => new api.SelectWalk({ get maxBytes() { return read(100); } }, bytes, Buffer.alloc(0), false).close()],
      ["SelectWalk common", (bytes, read) => new api.SelectWalk({ get maxBytes() { return read(100); } }, Buffer.alloc(0), bytes, false).close()],
      ["readPush with callable options", (bytes, read) => {
        const bound = Object.assign(() => {}, { lines: 10, bytes: 100 });

        Object.defineProperty(bound, "bytes", { get: () => read(100) });
        void api.readPush(bound, bytes);
      }],
    ];

    for (const [name, call] of getterCases) {
      test(`${name} rejects a view an options getter resizes out of bounds`, () => {
        const buffer = new ArrayBuffer(8, { maxByteLength: 8 });
        const bytes = new Uint8Array(buffer, 4, 4);

        assert.deepEqual(answerOf(() => call(bytes, (value) => {
          buffer.resize(2);

          return value;
        })), { code: "InvalidArg", blame: undefined, message: "a Uint8Array that ends past its buffer" });
      });
    }

    test("a thousand rounds of them leave the binding as it was: a reader made before reads its pack after", () => {
      const kept = new api.PackIngest(one, Buffer.alloc(0));

      for (let round = 0; round < 1000; round++) for (const [, call] of rows()) answerOf(call);

      assert.deepEqual([api.hashObject("blob", Buffer.from("x")), kept.step(Buffer.alloc(0), 1)], [X, { objects: [], next: { done: 0 } }]);
    });
  });

function shrunk(offset: number, length: number | undefined, to: number): Uint8Array {
  const buffer = new ArrayBuffer(8, { maxByteLength: 8 });

  new Uint8Array(buffer).set(Buffer.from("hi"));

  const bytes = new Uint8Array(buffer, offset, length);

  buffer.resize(to);

  return bytes;
}

function detached(): Uint8Array {
  const bytes = new Uint8Array(4);

  bytes.buffer.transfer();

  return bytes;
}
