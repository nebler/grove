import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { starting, removed } from "./bench-scripts.js";

describe("benchmark scripts own what they remove and report what failed", () => {
  it("an interrupt at any step removes exactly the volume and container the run has made by then, and nothing else", async () => {
    const both = ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"];

    const steps: [string, Record<string, string>, RegExp, string[]][] = [
      ["volume-create", { FAKE_SLOW: "volume-create" }, /^volume create /m, ["volume rm grove-bench-<id>-sessions"]],
      ["volume-made-not-returned", { FAKE_SLOW: "after-volume-create" }, /^volume create /m, ["volume rm grove-bench-<id>-sessions"]],
      ["container-made-no-cidfile", { FAKE_SLOW: "after-create", FAKE_CREATE_NO_CIDFILE: "1" }, /^create /m, both],
      ["create", { FAKE_SLOW: "create" }, /^create /m, both],
      ["start", { FAKE_SLOW: "start" }, /^start /m, both],
      ["part", { FAKE_SLOW: "part" }, /many\.ts create/, both],
      ["stop", { FAKE_SLOW: "stop" }, /^stop /m, both],
    ];

    for (const [name, env, when, gone] of steps) {
      const { status, calls } = await starting(`interrupt-${name}`, env, when, ["sessions"]);

      assert.deepEqual([name, status, removed(calls)], [name, 143, gone]);
    }
  });
});
