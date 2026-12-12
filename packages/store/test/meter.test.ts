import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { Meter } from "../src/meter.js";

const meter = () => new Meter({ bytes: 20, items: 0, reach: 0 });

describe("a meter's reservations", () => {
  it("a reservation charges before the work and gives back only what the work did not use, once", () => {
    const m = meter();
    const r = m.reserve("bytes", 10);

    assert.equal(m.left("bytes"), 10);
    r.settle(4);
    assert.equal(m.left("bytes"), 16);
    assert.throws(() => r.settle(4), /settled twice/);
    assert.equal(m.left("bytes"), 16);
  });

  it("a reservation with no room charges nothing and refuses", () => {
    const m = meter();

    assert.throws(() => m.reserve("bytes", 21), LimitError);
    assert.equal(m.left("bytes"), 20);
  });

  it("a settlement of more than was reserved, or of less than nothing, is refused and gives nothing back", () => {
    const m = meter();
    const r = m.reserve("bytes", 10);

    for (const used of [11, -1, Number.NaN]) assert.throws(() => r.settle(used), RangeError);

    assert.equal(m.left("bytes"), 10);
  });

  it("two reservations are settled each against its own amount, never one against the other's", () => {
    const m = meter();
    const first = m.reserve("bytes", 10);
    const second = m.reserve("bytes", 10);

    first.settle(0);
    assert.throws(() => first.settle(0), /settled twice/);
    second.settle(10);
    assert.equal(m.left("bytes"), 10);
  });
});

describe("a meter's scratch copy", () => {
  it("has the bytes and items the meter has left and no reach, and charging it leaves the meter as it was", () => {
    const m = new Meter({ bytes: 20, items: 5, reach: 7 });

    m.charge("bytes", 8);

    const scratch = m.scratch();

    scratch.charge("bytes", 12);
    scratch.charge("items", 5);

    assert.deepEqual([scratch.left("bytes"), scratch.left("items"), scratch.left("reach"), m.left("bytes"), m.left("items"), m.left("reach")], [0, 0, 0, 12, 5, 7]);
    assert.throws(() => scratch.charge("bytes", 1), LimitError);
  });
});
