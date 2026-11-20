// What makes the two bindings one interface: one index.d.ts, which both packages hold byte for
// byte; the same names exported, and nothing else; and the rule for an argument of the wrong type:
// an Error with no blame and no isLimit, whose code is napi's status for it in both bindings (the
// addon's from napi's own glue), which is what a caller may act on, and a message that is each
// binding's own, written out here for both. Says which binding it skipped, and why.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { bindings, skipped } from "./binding.js";

const declared = (crate: string) => readFileSync(new URL(`../../crates/${crate}/index.d.ts`, import.meta.url), "utf8");

test("the addon and the WebAssembly binding declare their interface in one index.d.ts, byte for byte", () => {
  assert.equal(declared("format-wasm"), declared("format-napi"));
});

for (const reason of skipped) test(reason, { skip: reason }, () => {});

/** How a call refused its argument: the Error's class, its code (if any), whether it has a blame or isLimit, and its message. */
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

for (const { name, api } of bindings) {
  describe(`${name}: the interface`, () => {
    test("exports what index.d.ts declares, and nothing else", () => {
      assert.deepEqual(Object.keys(api).toSorted(), [
        "CheckWalk",
        "DELIM",
        "FLUSH",
        "MAX_SIZE",
        "PackIngest",
        "ReachWalk",
        "SelectWalk",
        "advertisement",
        "checkObject",
        "checkSpecial",
        "hashObject",
        "isDotGit",
        "pkt",
        "readFetchV1",
        "readFetchV2",
        "readPush",
        "refsWanted",
        "sideband",
        "specialFiles",
        "validRefName",
      ]);
      // The addon's loader extends napi's class, whose prototype holds the methods it does not override.
      const methods = new Set<string>();

      for (let p: object | null = api.PackIngest.prototype; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        for (const key of Object.getOwnPropertyNames(p)) methods.add(key);
      }

      assert.deepEqual([...methods].toSorted(), ["charged", "close", "constructor", "giveBase", "noBase", "step"]);

      const walkMethods = new Set<string>();

      for (let p: object | null = api.ReachWalk.prototype; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        for (const key of Object.getOwnPropertyNames(p)) walkMethods.add(key);
      }

      assert.deepEqual([...walkMethods].toSorted(), ["answer", "close", "constructor", "mark", "reached", "step", "tips", "work"]);

      const checkMethods = new Set<string>();

      for (let p: object | null = api.CheckWalk.prototype; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        for (const key of Object.getOwnPropertyNames(p)) checkMethods.add(key);
      }

      assert.deepEqual([...checkMethods].toSorted(), ["answer", "checked", "close", "constructor", "forget", "judge", "kept", "reached", "refusal", "root", "specials", "step", "work"]);

      const methodsOf = (c: { prototype: object }) => {
        const out = new Set<string>();

        for (let p: object | null = c.prototype; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
          for (const key of Object.getOwnPropertyNames(p)) out.add(key);
        }

        return [...out].toSorted();
      };

      assert.deepEqual(methodsOf(api.SelectWalk), ["answer", "close", "constructor", "counts", "ids", "known", "page", "plan", "selected", "step", "work"]);

      // A plan is made by a selection alone: its class is the one its prototype names.
      const done = new api.SelectWalk({ maxBytes: 1 << 20 }, new Uint8Array(0), new Uint8Array(0), false);

      done.step(1);
      assert.deepEqual(methodsOf(done.plan(false).constructor), ["answer", "close", "constructor", "deltas", "entries", "ids", "objects", "step", "work"]);
    });

    test("an argument of the wrong type is refused with an Error that has napi's status as its code in both bindings and no blame, so it is never taken for the pusher's input", () => {
      const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
      const reader = () => new api.PackIngest(limits, Buffer.alloc(0));
      const toString = (what: string) => `Failed to convert JavaScript value \`${what}\` into rust type \`String\``;
      const bound = { lines: 10, bytes: 1000 };
      const flush = Buffer.from("0000");
      const head = Buffer.from(`${"0".repeat(40)}refs/heads/main`);

      // [case, the call, its code, the addon's message, the WebAssembly binding's message]
      // SAFETY, for every `as never` below: the types say what JavaScript may pass; each call passes what it may not.
      const calls: [string, () => void, string, string, string][] = [
        // SAFETY: as above.
        ["a kind that is a number", () => api.hashObject(7 as never, Buffer.alloc(1)), "StringExpected", toString("Number 7 "), "expected a string"],
        // SAFETY: as above.
        ["bytes that are a string", () => api.checkObject("blob", "x" as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["bytes that are an Int8Array", () => api.specialFiles(new Int8Array(1) as never), "InvalidArg", "expected a Uint8Array", "expected a Uint8Array"],
        // SAFETY: as above.
        ["a special file that is a number", () => api.checkSpecial(7 as never, Buffer.alloc(1)), "StringExpected", toString("Number 7 "), "expected a string"],
        // SAFETY: as above.
        ["no bytes", () => api.isDotGit(undefined as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["limits that are a number", () => new api.PackIngest(5 as never, Buffer.alloc(0)), "InvalidArg", "Missing field `maxPackBytes`", "maxPackBytes is missing"],
        // SAFETY: as above.
        ["limits without their fields", () => new api.PackIngest({} as never, Buffer.alloc(0)), "InvalidArg", "Missing field `maxPackBytes`", "maxPackBytes is missing"],
        // SAFETY: as above.
        ["a limit that is missing", () => new api.PackIngest({ ...limits, maxObjects: undefined as never }, Buffer.alloc(0)), "InvalidArg", "Missing field `maxObjects`", "maxObjects is missing"],
        // SAFETY: as above.
        ["a limit that is a string", () => new api.PackIngest({ ...limits, maxObjects: "1" as never }, Buffer.alloc(0)), "NumberExpected", "Failed to convert napi value String into rust type `f64` on PackLimits.maxObjects", "maxObjects must be a number"],
        // SAFETY: as above.
        ["a budget that is a string", () => reader().step("1" as never), "NumberExpected", "Failed to convert napi value String into rust type `f64`", "expected a number"],
        // SAFETY: as above.
        ["a base's kind that is a number", () => reader().giveBase(7 as never, Buffer.alloc(0)), "StringExpected", toString("Number 7 "), "expected a string"],
        // SAFETY: as above.
        ["a bound that is a number", () => api.readPush(5 as never, flush), "InvalidArg", "Missing field `lines`", "lines is missing"],
        // SAFETY: as above.
        ["a bound without its fields", () => api.readFetchV2({} as never, flush), "InvalidArg", "Missing field `lines`", "lines is missing"],
        // SAFETY: as above.
        ["a bound's bytes that are missing", () => api.readFetchV1({ lines: 1 } as never, flush), "InvalidArg", "Missing field `bytes`", "bytes is missing"],
        // SAFETY: as above.
        ["a bound's lines that are a string", () => api.refsWanted({ ...bound, lines: "1" as never }, flush, Buffer.alloc(0)), "NumberExpected", "Failed to convert napi value String into rust type `f64` on Bound.lines", "lines must be a number"],
        // SAFETY: as above.
        ["a body that is a string", () => api.readPush(bound, "x" as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["a counter that is a number", () => api.readPush(bound, flush, 5 as never), "InvalidArg", "", "expected a Float64Array of two"],
        // SAFETY: as above.
        ["a counter that is a Float32Array", () => api.readFetchV2(bound, flush, new Float32Array(2) as never), "InvalidArg", "expected a Float64Array of two", "expected a Float64Array of two"],
        // SAFETY: as above.
        ["names that are a string", () => api.refsWanted(bound, flush, "HEAD\0" as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["deleting that is a number", () => api.validRefName(Buffer.from("refs/heads/a"), 1 as never), "BooleanExpected", "Failed to convert napi value into rust type `bool`", "expected a boolean"],
        // SAFETY: as above.
        ["a service that is a number", () => api.advertisement(5 as never, false, head, Buffer.alloc(0)), "StringExpected", toString("Number 5 "), "expected a string"],
        // SAFETY: as above.
        ["a walk's scope that is a number", () => new api.ReachWalk({ maxBytes: 1 }, Buffer.alloc(0), 5 as never), "StringExpected", toString("Number 5 "), "expected a string"],
        // SAFETY: as above.
        ["stored objects to mark that are a string", () => new api.ReachWalk({ maxBytes: 1 }, Buffer.alloc(0), "everything").mark("x" as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["a check's root that is a string", () => new api.CheckWalk({ maxBytes: 1 }).root("x" as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["a check's root's type that is a number", () => new api.CheckWalk({ maxBytes: 1 }).root(Buffer.alloc(40), 5 as never), "StringExpected", toString("Number 5 "), "expected a string"],
        // SAFETY: as above.
        ["a check's special file that is a number", () => new api.CheckWalk({ maxBytes: 1 }).kept(Buffer.alloc(40), 5 as never), "StringExpected", toString("Number 5 "), "expected a string"],
        // SAFETY: as above.
        ["a check's blob that is a string", () => new api.CheckWalk({ maxBytes: 1 }).judge(Buffer.alloc(40), "gitmodules", "x" as never), "InvalidArg", "", "expected a Uint8Array"],
        // A kept verdict is no problem only where it is null or undefined.
        ...([["x", ""], [5, ""], [{}, ""], [new Uint16Array(1), "expected a Uint8Array"], [new DataView(new ArrayBuffer(1)), ""]] as const).map(([problem, napi]): [string, () => void, string, string, string] => [
          `a check's kept problem that is ${Object.prototype.toString.call(problem)}`,
          // SAFETY: as above.
          () => new api.CheckWalk({ maxBytes: 1 }).kept(Buffer.alloc(40), "gitmodules", problem as never),
          "InvalidArg",
          napi,
          "expected a Uint8Array",
        ]),
        // SAFETY: as above.
        ["a check's limits without their field", () => new api.CheckWalk({} as never), "InvalidArg", "Missing field `maxBytes`", "maxBytes is missing"],
        // SAFETY: as above.
        ["v2 that is a number", () => api.advertisement("git-upload-pack", 1 as never, head, Buffer.alloc(0)), "BooleanExpected", "Failed to convert napi value into rust type `bool`", "expected a boolean"],
        // SAFETY: as above.
        ["refs that are a string", () => api.advertisement("git-upload-pack", false, head, "x" as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["data to frame that is a string", () => api.pkt("x" as never), "InvalidArg", "", "expected a Uint8Array"],
        // SAFETY: as above.
        ["a band that is a string", () => api.sideband("1" as never, Buffer.from("x"), 6), "NumberExpected", "Failed to convert napi value String into rust type `f64`", "expected a number"],
        // SAFETY: as above.
        ["a packet size that is a string", () => api.sideband(1, Buffer.from("x"), "6" as never), "NumberExpected", "Failed to convert napi value String into rust type `f64`", "expected a number"],
      ];

      assert.deepEqual(
        calls.map(([what, call]) => [what, refusal(call)]),
        calls.map(([what, , code, napi, wasm]) => [what, ["Error", code, "no blame", "no isLimit", name === "napi" ? napi : wasm]]),
      );
    });

    // napi's glue reads a field of null as JavaScript does, and so does the WebAssembly binding's
    // loader: the engine's TypeError, with no code.
    test("limits that are null throw the engine's TypeError, with no code and no blame, in both", () => {
      const message = name === "napi" ? "Cannot convert undefined or null to object" : "Cannot read properties of null (reading 'maxPackBytes')";

      // SAFETY: the type says what JavaScript may pass; this passes what it may not.
      assert.deepEqual(refusal(() => new api.PackIngest(null as never, Buffer.alloc(0))), ["TypeError", "no code", "no blame", "no isLimit", message]);
    });

    test("a bound that is null throws the engine's TypeError, with no code and no blame, in both", () => {
      const message = name === "napi" ? "Cannot convert undefined or null to object" : "Cannot read properties of null (reading 'lines')";

      // SAFETY: the type says what JavaScript may pass; this passes what it may not.
      assert.deepEqual(refusal(() => api.readPush(null as never, Buffer.from("0000"))), ["TypeError", "no code", "no blame", "no isLimit", message]);
    });
  });
}
