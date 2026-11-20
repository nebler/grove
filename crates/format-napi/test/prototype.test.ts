// What only the addon does against a setter on Object.prototype for `code` that throws: an Error
// napi's own glue makes, for an argument of the wrong type before the addon runs, makes a debug
// build abort (napi-rs's `debug_assert` that `napi_create_error` succeeded panics outside any
// catch); a release build throws the setter's error. An Error the addon makes throws the setter's
// error in every build, as the WebAssembly binding's does (test/bindings/checks.test.ts). Skipped,
// saying so, until scripts/build-addon.sh has built the addon.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";

const built = existsSync(new URL("../grove-format.node", import.meta.url));
const skip = built ? false : "the addon is not built: run scripts/build-addon.sh";

/** What a child Node printed and how it ended. */
interface Ended {
  printed: string;
  status: number | null;
  signal: string | null;
}

/**
 * What a child Node prints and how it ends, after it calls `call` (JavaScript calling `addon`) with
 * such a setter: "the setter's error" if that is what the call throws. A child, so that an abort
 * is a failed test and not the end of the run. Also whether it printed a Rust panic.
 */
function withThrowingCode(call: string): [Ended, boolean] {
  const script = `
    const addon = await import(${JSON.stringify(new URL("../index.js", import.meta.url).href)});
    const thrown = new Error("from the setter");

    Object.defineProperty(Object.prototype, "code", { configurable: true, set() { throw thrown; } });

    try {
      ${call};
      console.log("nothing thrown");
    } catch (e) {
      console.log(e === thrown ? "the setter's error" : "another error");
    } finally {
      delete Object.prototype.code;
    }
  `;

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });

  return [{ printed: child.stdout.trim(), status: child.status, signal: child.signal }, child.stderr.includes("panicked")];
}

test("a setter on Object.prototype for `code` that throws makes an error napi's glue makes abort a debug build only", { skip }, () => {
  // Out of order: the addon refuses it, and makes the Error. A debug build panics as it makes the
  // Error (napi-rs's debug_assert), and catches it; a release build has no such assert.
  const [, debug] = withThrowingCode('addon.checkObject("tree", Buffer.from("100644 b\\0aaaaaaaaaaaaaaaaaaaa100644 a\\0aaaaaaaaaaaaaaaaaaaa", "latin1"))');
  // A kind that is not a string: napi's glue refuses it, and makes the Error, before the addon runs.
  const [glueMade] = withThrowingCode("addon.checkObject(7, Buffer.alloc(1))");
  const lives: Ended = { printed: "the setter's error", status: 0, signal: null };

  assert.deepEqual(glueMade, debug ? { printed: "", status: null, signal: "SIGABRT" } : lives);
});
