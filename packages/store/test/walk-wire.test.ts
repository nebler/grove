import assert from "node:assert/strict";
import { it } from "node:test";
import { type Check, rustChecks } from "../src/format/checked.js";

it("a special file whose kind the check names by a byte other than m or a fails the check, and is neither judged nor kept as .gitattributes", async () => {
  const blob = "b".repeat(40);
  const judged: string[] = [];
  const kept: string[] = [];
  let steps = 0;

  const check: Check = {
    root: () => {},
    step: () => (steps++ === 0 ? "special" : "settled"),
    answer: () => {},
    offer: () => {},
    specials: () => Buffer.from(`${blob}x`, "latin1"),
    kept: () => {},
    judge: (_id, kind) => {
      judged.push(kind);

      return null;
    },
    refusal: () => null,
    checked: () => new Uint8Array(0),
    parentCount: () => 0,
    parents: () => new Uint8Array(0),
    reached: () => new Uint8Array(0),
    forget: () => {},
    work: () => 0,
    close: () => {},
  };

  const store = {
    pushed: () => undefined,
    charge() {},
    lookUp: async () => [],
    bodies: async function* () {},
    verdicts: async () => new Map<string, string | null>(),
    blob: async () => Buffer.from("x"),
    keep: async (oid: string, kind: string) => void kept.push(`${oid} ${kind}`),
  };

  const checks = rustChecks(() => check)();
  const thrown = await checks.check(store, { oid: "c".repeat(40), type: "commit" }, null).then(() => "nothing thrown", (e: Error) => e.message);

  assert.deepEqual({ thrown, judged, kept }, { thrown: 'the check named a special file of kind "x"', judged: [], kept: [] });
});
