import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ObjectType } from "../src/format/objects.js";
import { OBJECT_CASES as CASES, OBJECT_STRICTER as STRICTER } from "./check-cases.js";
import { type Base, base, disagreements } from "./fsck-oracle.js";
import { Git } from "./oracle.js";

describe("objects a ref may name, judged by git fsck --strict", () => {
  const template = new Git();
  let b: Base;

  before(() => {
    b = base(template);
  });

  after(() => template.remove());

  it(`agrees with git on ${CASES.length} commits, tags and trees, well formed and not`, async () => {
    const judged = CASES.map(([what, type, make]): [string, { type: ObjectType; data: Buffer }] => [what, { type, data: make(b) }]);

    assert.deepEqual(await disagreements(template, b, judged, STRICTER), []);
  });
});
