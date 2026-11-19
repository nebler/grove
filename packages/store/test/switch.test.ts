// The switch between the TypeScript and the Rust format layer (src/format/switch.ts): which
// values of GROVE_FORMAT it takes, and that under `both` a difference is counted, kept and
// logged, and never thrown.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Difference, Differences, both, modeOf } from "../src/format/switch.js";

const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const WRONG = "0123456789012345678901234567890123456789";

describe("GROVE_FORMAT", () => {
  test("is ts unset, and takes ts, rust and both", () => {
    assert.deepEqual([undefined, "ts", "rust", "both"].map(modeOf), ["ts", "ts", "rust", "both"]);
  });

  test("of any other value is an error that names the three", () => {
    assert.throws(() => modeOf("Rust"), { message: 'GROVE_FORMAT is "Rust": it must be ts (the default), rust or both' });
  });
});

describe("both", () => {
  test("answers with the Rust's id and counts, keeps and logs a different one without throwing", () => {
    const logged: Difference[] = [];
    const differences = new Differences((d) => logged.push(d));
    const hash = both(() => EMPTY_BLOB, () => WRONG, differences);
    const want = { call: "hashObject", kind: "blob", size: 0, ts: EMPTY_BLOB, rust: WRONG };

    assert.equal(hash("blob", new Uint8Array()), WRONG);
    assert.deepEqual({ count: differences.count, last: differences.last, logged }, { count: 1, last: [want], logged: [want] });
  });

  test("counts a Rust that throws where the TypeScript does not, and throws the Rust's error", () => {
    const differences = new Differences(() => {});
    const thrown = Object.assign(new Error("invalid object type"), { code: "object.bad_type" });
    const hash = both(() => EMPTY_BLOB, () => { throw thrown; }, differences);

    assert.throws(() => hash("blob", new Uint8Array()), thrown);
    assert.deepEqual(differences.last, [{ call: "hashObject", kind: "blob", size: 0, ts: EMPTY_BLOB, rust: "throws object.bad_type: invalid object type" }]);
  });

  test("counts nothing when the two agree, and keeps only the last 100", () => {
    const differences = new Differences(() => {});
    const agree = both(() => EMPTY_BLOB, () => EMPTY_BLOB, differences);
    const differ = both(() => EMPTY_BLOB, () => WRONG, differences);

    agree("blob", new Uint8Array());

    for (let size = 0; size < 101; size++) differ("blob", new Uint8Array(size));

    assert.deepEqual({ count: differences.count, kept: differences.last.length, first: differences.last[0]?.size }, { count: 101, kept: 100, first: 1 });
  });
});
