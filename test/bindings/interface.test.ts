import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { api } from "./binding.js";

function refusal(call: () => void): string[] | "nothing thrown" {
  try {
    call();

    return "nothing thrown";
  } catch (e) {
    if (!(e instanceof Error)) throw e;

    const code = "code" in e ? String(e.code) : "no code";

    return [e.constructor.name, code, Object.hasOwn(e, "blame") ? "blame" : "no blame", Object.hasOwn(e, "isLimit") ? "isLimit" : "no isLimit", e.message];
  }
}

describe("napi: the interface", () => {
  test("exports what index.d.ts declares, and nothing else", () => {
    assert.deepEqual(Object.keys(api).toSorted(), [
      "CheckWalk",
      "DELIM",
      "FLUSH",
      "MAX_SIZE",
      "PackStream",
      "ReachWalk",
      "SelectWalk",
      "advertisement",
      "applyDelta",
      "commitParents",
      "hashObject",
      "isDotGit",
      "pkt",
      "readFetchV1",
      "readFetchV2",
      "readPush",
      "refsWanted",
      "sideband",
      "tagTarget",
      "validRefName",
    ]);

    const methodsOf = (c: { prototype: object }) => {
      const out = new Set<string>();

      for (let p: object | null = c.prototype; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        for (const key of Object.getOwnPropertyNames(p)) out.add(key);
      }

      return [...out].toSorted();
    };

    assert.deepEqual(methodsOf(api.PackStream), ["charged", "close", "constructor", "counts", "feed", "finish", "giveBase", "nextBases", "noBase", "read"]);
    assert.deepEqual(methodsOf(api.ReachWalk), ["answer", "close", "constructor", "mark", "reached", "step", "tips", "work"]);
    assert.deepEqual(methodsOf(api.CheckWalk), ["answer", "checked", "close", "constructor", "forget", "judge", "kept", "offer", "parentCount", "parents", "reached", "refusal", "root", "specials", "step", "work"]);
    assert.deepEqual(methodsOf(api.SelectWalk), ["answer", "close", "constructor", "ids", "page", "plan", "step", "work"]);

    const done = new api.SelectWalk({ maxBytes: 1 << 20 }, new Uint8Array(0), new Uint8Array(0), false);

    done.step(1);
    assert.deepEqual(methodsOf(done.plan(false).constructor), ["answer", "close", "constructor", "deltas", "entries", "ids", "objects", "step", "work"]);
  });

  test("a method the loader hands to the addon unwrapped, so with no refusal of a SharedArrayBuffer, is one of these, which take no bytes", () => {
    const unwrapped = (c: { prototype: object }) =>
      Object.getOwnPropertyNames(Object.getPrototypeOf(c.prototype))
        .filter((method) => !Object.hasOwn(c.prototype, method))
        .toSorted();

    const done = new api.SelectWalk({ maxBytes: 1 << 20 }, new Uint8Array(0), new Uint8Array(0), false);

    done.step(1);
    assert.deepEqual(
      [unwrapped(api.PackStream), unwrapped(api.ReachWalk), unwrapped(api.CheckWalk), unwrapped(api.SelectWalk), unwrapped(done.plan(false).constructor)],
      [
        ["charged", "close", "counts", "finish", "nextBases", "noBase"],
        ["close", "step", "work"],
        ["checked", "close", "forget", "parentCount", "parents", "refusal", "specials", "step", "work"],
        ["close", "ids", "step", "work"],
        ["close", "deltas", "entries", "ids", "objects", "step", "work"],
      ],
    );
  });

  test("an argument of the wrong type is refused with an Error that has napi's status as its code and no blame, so it is never taken for the pusher's input", () => {
    const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
    const reader = () => new api.PackStream(limits);
    const toString = (what: string) => `Failed to convert JavaScript value \`${what}\` into rust type \`String\``;
    const bound = { lines: 10, bytes: 1000 };
    const flush = Buffer.from("0000");
    const head = Buffer.from(`${"0".repeat(40)}refs/heads/main`);

    const calls: [string, () => void, string, string][] = [
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a kind that is a number", () => api.hashObject(7 as never, Buffer.alloc(1)), "StringExpected", toString("Number 7 ")],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["bytes that are a string", () => api.hashObject("blob", "x" as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a special file that is a number", () => new api.CheckWalk({ maxBytes: 1 }).judge(Buffer.alloc(40), 7 as never, Buffer.alloc(1)), "StringExpected", toString("Number 7 ")],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["no bytes", () => api.isDotGit(undefined as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["limits that are a number", () => new api.PackStream(5 as never), "InvalidArg", "Missing field `maxPackBytes`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["limits without their fields", () => new api.PackStream({} as never), "InvalidArg", "Missing field `maxPackBytes`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a limit that is missing", () => new api.PackStream({ ...limits, maxObjects: undefined as never }), "InvalidArg", "Missing field `maxObjects`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a limit that is a string", () => new api.PackStream({ ...limits, maxObjects: "1" as never }), "NumberExpected", "Failed to convert napi value String into rust type `f64` on PackLimits.maxObjects"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a budget that is a string", () => reader().feed(Buffer.alloc(0), "1" as never), "NumberExpected", "Failed to convert napi value String into rust type `f64`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a base's kind that is a number", () => reader().giveBase(7 as never, Buffer.alloc(0)), "StringExpected", toString("Number 7 ")],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a bound that is a number", () => api.readPush(5 as never, flush), "InvalidArg", "Missing field `lines`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a bound without its fields", () => api.readFetchV2({} as never, flush), "InvalidArg", "Missing field `lines`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a bound's bytes that are missing", () => api.readFetchV1({ lines: 1 } as never, flush), "InvalidArg", "Missing field `bytes`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a bound's lines that are a string", () => api.refsWanted({ ...bound, lines: "1" as never }, flush, Buffer.alloc(0)), "NumberExpected", "Failed to convert napi value String into rust type `f64` on Bound.lines"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a body that is a string", () => api.readPush(bound, "x" as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a counter that is a number", () => api.readPush(bound, flush, 5 as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a counter that is a Float32Array", () => api.readFetchV2(bound, flush, new Float32Array(2) as never), "InvalidArg", "expected a Float64Array of two"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["names that are a string", () => api.refsWanted(bound, flush, "HEAD\0" as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["deleting that is a number", () => api.validRefName(Buffer.from("refs/heads/a"), 1 as never), "BooleanExpected", "Failed to convert napi value into rust type `bool`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a service that is a number", () => api.advertisement(5 as never, false, head, Buffer.alloc(0)), "StringExpected", toString("Number 5 ")],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a walk's scope that is a number", () => new api.ReachWalk({ maxBytes: 1 }, Buffer.alloc(0), 5 as never), "StringExpected", toString("Number 5 ")],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["stored objects to mark that are a string", () => new api.ReachWalk({ maxBytes: 1 }, Buffer.alloc(0), "everything").mark("x" as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a check's root that is a string", () => new api.CheckWalk({ maxBytes: 1 }).root("x" as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a check's root's type that is a number", () => new api.CheckWalk({ maxBytes: 1 }).root(Buffer.alloc(40), 5 as never), "StringExpected", toString("Number 5 ")],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a check's special file that is a number", () => new api.CheckWalk({ maxBytes: 1 }).kept(Buffer.alloc(40), 5 as never), "StringExpected", toString("Number 5 ")],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a check's blob that is a string", () => new api.CheckWalk({ maxBytes: 1 }).judge(Buffer.alloc(40), "gitmodules", "x" as never), "InvalidArg", ""],
      ...([["x", ""], [5, ""], [{}, ""], [new Uint16Array(1), "expected a Uint8Array"], [new DataView(new ArrayBuffer(1)), ""]] as const).map(([problem, message]): [string, () => void, string, string] => [
        `a check's kept problem that is ${Object.prototype.toString.call(problem)}`,
        // SAFETY: passing an invalid runtime type to verify napi refusal.
        () => new api.CheckWalk({ maxBytes: 1 }).kept(Buffer.alloc(40), "gitmodules", problem as never),
        "InvalidArg",
        message,
      ]),
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a check's limits without their field", () => new api.CheckWalk({} as never), "InvalidArg", "Missing field `maxBytes`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["v2 that is a number", () => api.advertisement("git-upload-pack", 1 as never, head, Buffer.alloc(0)), "BooleanExpected", "Failed to convert napi value into rust type `bool`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["refs that are a string", () => api.advertisement("git-upload-pack", false, head, "x" as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["data to frame that is a string", () => api.pkt("x" as never), "InvalidArg", ""],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a band that is a string", () => api.sideband("1" as never, Buffer.from("x"), 6), "NumberExpected", "Failed to convert napi value String into rust type `f64`"],
      // SAFETY: passing an invalid runtime type to verify napi refusal.
      ["a packet size that is a string", () => api.sideband(1, Buffer.from("x"), "6" as never), "NumberExpected", "Failed to convert napi value String into rust type `f64`"],
    ];

    assert.deepEqual(
      calls.map(([what, call]) => [what, refusal(call)]),
      calls.map(([what, , code, message]) => [what, ["Error", code, "no blame", "no isLimit", message]]),
    );
  });

  test("limits that are null throw the engine's TypeError, with no code and no blame", () => {
    // SAFETY: the type says what JavaScript may pass; this passes what it may not.
    assert.deepEqual(refusal(() => new api.PackStream(null as never)), ["TypeError", "no code", "no blame", "no isLimit", "Cannot convert undefined or null to object"]);
  });

  test("a bound that is null throws the engine's TypeError, with no code and no blame", () => {
    // SAFETY: the type says what JavaScript may pass; this passes what it may not.
    assert.deepEqual(refusal(() => api.readPush(null as never, Buffer.from("0000"))), ["TypeError", "no code", "no blame", "no isLimit", "Cannot convert undefined or null to object"]);
  });
});
