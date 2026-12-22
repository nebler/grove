import assert from "node:assert/strict";
import { test } from "node:test";
import { type Measured, compare, differences, spreadOf, steadiness, table } from "../scripts/scale/report.js";
import { quantile } from "../scripts/scale/client.js";

const runs = (system: string, cloneMs: number[], statements: number): Measured[] => cloneMs.map((ms) => ({ system, metrics: { cloneMs: ms, cloneStatements: statements }, failures: [] }));

test("runs that overlap are inside the noise, whatever their medians", () => {
  assert.equal(compare("cloneMs", [100, 101, 102, 140], [130, 150, 160, 170]), "inside the noise");
});

test("runs that lie wholly apart are a difference, in the direction they moved", () => {
  assert.equal(compare("cloneMs", [100, 101, 102, 103], [120, 121, 122, 123]), "higher");
  assert.equal(compare("cloneMs", [120, 121, 122, 123], [100, 101, 102, 103]), "lower");
});

test("a time that moved by a twentieth or less is inside the noise even when no run overlaps", () => {
  assert.equal(compare("cloneMs", [100, 100, 100, 101], [104, 104, 104, 105]), "inside the noise");
});

test("a statement count that moved at all is a difference", () => {
  assert.equal(compare("cloneStatements", [1000, 1000, 1000, 1000], [1001, 1001, 1001, 1001]), "higher");
  assert.equal(compare("cloneStatements", [1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000]), "same");
});

test("fewer than four runs of either side decide nothing", () => {
  assert.equal(compare("cloneMs", [1, 1, 1], [9, 9, 9, 9]), "too few repeats");
  assert.equal(compare("cloneMs", [1, 1, 1, 1], []), "too few repeats");
});

test("a spread is the median and both ends, and nothing measured has none", () => {
  assert.deepEqual(spreadOf([4, 1, 3, 2]), { median: 2.5, min: 1, max: 4 });
  assert.deepEqual(spreadOf([5, 1, 3]), { median: 3, min: 1, max: 5 });
  assert.equal(spreadOf([]), null);
});

test("a quantile is a value that was measured, so one stall in twenty shows in the maximum and not the p95", () => {
  const pushes = [...Array.from({ length: 19 }, () => 5), 900];

  assert.deepEqual([quantile(pushes, 0.5), quantile(pushes, 0.95), quantile(pushes, 1)], [5, 5, 900]);
});

test("a comparison lists what differs and counts what does not", () => {
  const measured = [...runs("old", [100, 101, 102, 103], 40), ...runs("new", [50, 51, 52, 53], 40)];

  assert.equal(differences("agent", measured, "old", "new"), [
    "#### agent: new against old", "",
    "- cloneMs: lower, 102 (100–103) → 51.5 (50–53) ms, ×0.51",
    "- 1 other measurements are the same or inside the noise", "",
  ].join("\n"));
});

test("a table shows a failure under it and a dash for what was not measured", () => {
  const shown = table("agent", [...runs("old", [100, 110], 40), { system: "git", metrics: {}, failures: ["cloneMs: refused"] }], ["old", "git"]);

  assert.ok(shown.includes("| clone: ms / statements | 105 (100–110) / 40 | – / – |"));
  assert.ok(shown.endsWith("\n**git failed**: cloneMs: refused\n"));
});

test("what only one commit could do is listed as that, not as too few repeats", () => {
  const measured = [{ system: "old", metrics: {}, failures: ["cloneMs: refused"] }, ...runs("new", [50, 52], 40)];

  assert.ok(differences("agent", measured, "old", "new").includes("- cloneMs: measured only at new, 51 (50–52) ms\n"));
});

test("one slow run in twenty is reported, and three make the times suspect", () => {
  const usual = Array.from({ length: 17 }, () => 100);

  assert.equal(steadiness([...usual, 100, 100, 150]), "1 of 20 runs began with the machine over 10% slower than usual.");
  assert.equal(steadiness([...usual, 150, 150, 150]), "**3 of 20 runs began with the machine over 10% slower than usual.** Run again when it is idle before you trust a time.");
});
