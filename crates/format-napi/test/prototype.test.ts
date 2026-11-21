import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";

const built = existsSync(new URL("../grove-format.node", import.meta.url));
const skip = built ? false : "the addon is not built: run scripts/build-addon.sh";

interface Ended {
  printed: string;
  status: number | null;
  signal: string | null;
}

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
  const [, debug] = withThrowingCode('addon.hashObject("unknown", Buffer.alloc(0))');
  const [glueMade] = withThrowingCode("addon.hashObject(7, Buffer.alloc(1))");
  const lives: Ended = { printed: "the setter's error", status: 0, signal: null };

  assert.deepEqual(glueMade, debug ? { printed: "", status: null, signal: "SIGABRT" } : lives);
});
