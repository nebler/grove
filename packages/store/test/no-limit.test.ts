import assert from "node:assert/strict";
import { test } from "node:test";
import { addon, bytesLimit, objectsLimit } from "../src/format/addon.js";

const one = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };

function taken(limits: typeof one): string {
  try {
    new addon.PackStream(limits).close();

    return "taken";
  } catch (e) {
    if (!(e instanceof Error) || !("code" in e)) throw e;

    return String(e.code);
  }
}

test("no limit of bytes is the most the addon takes: 2^53 - 1 makes a reader, and one more is refused as no number", () => {
  const most = bytesLimit(Infinity);

  assert.deepEqual([most, taken({ ...one, maxObjectBytes: most }), taken({ ...one, maxObjectBytes: most + 1 })], [2 ** 53 - 1, "taken", "napi.bad_number"]);
});

test("no limit of objects is the most the addon takes: 2^32 - 1 makes a reader, and one more is refused as no number", () => {
  const most = objectsLimit(Infinity);

  assert.deepEqual([most, taken({ ...one, maxObjects: most }), taken({ ...one, maxObjects: most + 1 })], [2 ** 32 - 1, "taken", "napi.bad_number"]);
});
