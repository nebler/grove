import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_REQUEST_MEMORY_MIB, admission, requestMemoryBytes } from "../src/admission.js";

describe("rivet process admission", () => {
  it("parses GROVE_REQUEST_MEMORY_MIB with a default for an 8 GB host and rejects invalid settings", () => {
    assert.equal(DEFAULT_REQUEST_MEMORY_MIB, 3072);
    assert.equal(requestMemoryBytes(undefined), 3072 * 2 ** 20);
    assert.equal(requestMemoryBytes("   "), 3072 * 2 ** 20);
    assert.equal(requestMemoryBytes("2048"), 2048 * 2 ** 20);
    assert.equal(requestMemoryBytes("4096"), 4096 * 2 ** 20);

    for (const bad of ["0", "-512", "abc", "Infinity", "NaN"]) assert.throws(() => requestMemoryBytes(bad), RangeError, bad);
  });

  it("shares one process-wide Admission instance", () => {
    assert.equal(admission.budget, requestMemoryBytes(process.env.GROVE_REQUEST_MEMORY_MIB));
    assert.equal(admission.used, 0);
  });
});
