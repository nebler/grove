// What makes the two bindings one interface: one index.d.ts, which both packages hold byte for
// byte; the same names exported, and nothing else; and the rule for an argument of the wrong type,
// told by its blame (none) and not by its code, which is each binding's own (napi's status in the
// addon, `wasm.bad_argument` in the WebAssembly binding). Says which binding it skipped, and why.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { bindings, skipped } from "./binding.js";

const declared = (crate: string) => readFileSync(new URL(`../../crates/${crate}/index.d.ts`, import.meta.url), "utf8");

test("the addon and the WebAssembly binding declare their interface in one index.d.ts, byte for byte", () => {
  assert.equal(declared("format-wasm"), declared("format-napi"));
});

for (const reason of skipped) test(reason, { skip: reason }, () => {});

/** How a call refused its argument: whether it threw an Error, with a code, a blame and isLimit. */
function refusal(call: () => void): string {
  try {
    call();

    return "nothing thrown";
  } catch (e) {
    if (!(e instanceof Error)) return "not an Error";

    const has = (key: string) => (Object.hasOwn(e, key) ? key : `no ${key}`);

    return [has("code"), has("blame"), has("isLimit")].join(", ");
  }
}

for (const { name, api } of bindings) {
  describe(`${name}: the interface`, () => {
    test("exports what index.d.ts declares, and nothing else", () => {
      assert.deepEqual(Object.keys(api).toSorted(), ["MAX_SIZE", "PackIngest", "checkObject", "checkSpecial", "hashObject", "isDotGit", "specialFiles"]);
      // The addon's loader extends napi's class, whose prototype holds the methods it does not override.
      const methods = new Set<string>();

      for (let p: object | null = api.PackIngest.prototype; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        for (const key of Object.getOwnPropertyNames(p)) methods.add(key);
      }

      assert.deepEqual([...methods].toSorted(), ["charged", "close", "constructor", "giveBase", "noBase", "step"]);
    });

    test("an argument of the wrong type is refused with an Error that has a code and no blame, so it is never taken for the pusher's input", () => {
      const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
      const reader = () => new api.PackIngest(limits, Buffer.alloc(0));

      // SAFETY, for every `as never` below: the types say what JavaScript may pass; each call passes what it may not.
      const calls: [string, () => void][] = [
        // SAFETY: as above.
        ["a kind that is a number", () => api.hashObject(7 as never, Buffer.alloc(1))],
        // SAFETY: as above.
        ["bytes that are a string", () => api.checkObject("blob", "x" as never)],
        // SAFETY: as above.
        ["bytes that are an Int8Array", () => api.specialFiles(new Int8Array(1) as never)],
        // SAFETY: as above.
        ["a special file that is a number", () => api.checkSpecial(7 as never, Buffer.alloc(1))],
        // SAFETY: as above.
        ["no bytes", () => api.isDotGit(undefined as never)],
        // SAFETY: as above.
        ["limits that are a number", () => new api.PackIngest(5 as never, Buffer.alloc(0))],
        // SAFETY: as above.
        ["limits without their fields", () => new api.PackIngest({} as never, Buffer.alloc(0))],
        // SAFETY: as above.
        ["a limit that is a string", () => new api.PackIngest({ ...limits, maxObjects: "1" as never }, Buffer.alloc(0))],
        // SAFETY: as above.
        ["a budget that is a string", () => reader().step("1" as never)],
        // SAFETY: as above.
        ["a base's kind that is a number", () => reader().giveBase(7 as never, Buffer.alloc(0))],
      ];

      assert.deepEqual(
        calls.map(([what, call]) => [what, refusal(call)]),
        calls.map(([what]) => [what, "code, no blame, no isLimit"]),
      );
    });
  });
}
