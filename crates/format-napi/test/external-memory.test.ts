import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import type { PackLimits, PackStream } from "../index.js";
import { entryHead, packOf } from "../../../test/bindings/packs.js";

const built = existsSync(new URL("../grove-format.node", import.meta.url));
const addon = built ? await import("../index.js") : undefined;
const skip = built ? false : "the addon is not built: run scripts/build-addon.sh";

const MAX = Number.MAX_SAFE_INTEGER;
const WIDE: PackLimits = { maxPackBytes: MAX, maxObjectBytes: MAX, maxObjects: 2 ** 32 - 1, maxTotalBytes: MAX, maxBaseBytes: MAX };

const rss = () => process.memoryUsage().rss;

function varint(n: number): number[] {
  const out = [n & 0x7f];

  for (let rest = Math.floor(n / 128); rest > 0; rest = Math.floor(rest / 128)) {
    out[out.length - 1] = (out.at(-1) ?? 0) | 0x80;
    out.push(rest & 0x7f);
  }

  return out;
}

test("tells V8 of the base it holds: 40 readers JavaScript forgets once given a base of 32 MiB peak under 512 MiB", { skip }, async () => {
  if (!addon) return;

  const base = randomBytes(32 << 20);
  const id = createHash("sha1").update(`blob ${base.length}\0`).update(base).digest();
  const delta = Buffer.from([...varint(base.length), 1, 0x90, 1]);
  const pack = packOf([[entryHead(7, delta.length), id, deflateSync(delta)]]);
  const start = rss();
  let peak = 0;

  for (let i = 0; i < 40; i++) {
    const reader: PackStream = new addon.PackStream(WIDE);

    reader.feed(pack, MAX);
    assert.deepEqual(reader.finish(MAX).next, { need: id.toString("hex") });
    reader.giveBase("blob", base);
    await new Promise(setImmediate);
    peak = Math.max(peak, rss() - start);
  }

  assert.ok(peak < 512 << 20, `${peak >> 20} MiB more at the peak`);
});
