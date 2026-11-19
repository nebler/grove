// What a step allocates in Rust beside the core, measured in the addon's counting build
// (scripts/build-addon.sh --counting), whose global allocator is crates/format-alloc-tests' and
// whose `recount` export reads what it counted, leaving out the core's own steps. The count runs
// from JavaScript's call of `step` to its return: napi's glue for the method, the reader's
// bookkeeping, and the batch made JavaScript values. Skipped, saying so, until that build exists.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import type { Batch, PackIngest, PackLimits } from "../index.js";

interface Count {
  allocated: number;
  freed: number;
  peak: number;
}

interface Counting {
  PackIngest: new (limits: PackLimits, pack: Uint8Array) => PackIngest;
  recount(): Count;
}

const file = new URL("../grove-format-counting.node", import.meta.url);
const built = existsSync(file);
const addon: Counting | undefined = built ? createRequire(import.meta.url)(file.pathname) : undefined;
const skip = built ? false : "the counting build is absent: run scripts/build-addon.sh --counting";

const MAX = Number.MAX_SAFE_INTEGER;
const WIDE: PackLimits = { maxPackBytes: MAX, maxObjectBytes: MAX, maxObjects: 2 ** 32 - 1, maxTotalBytes: MAX, maxBaseBytes: MAX };

const id = (kind: string, data: Buffer) => createHash("sha1").update(`${kind} ${data.length}\0`).update(data).digest();

/** A pack entry's header: its type and size, 4 bits then 7 a byte. */
function head(type: number, size: number): Buffer {
  const out = [(type << 4) | (size & 15)];

  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    out[out.length - 1] = (out.at(-1) ?? 0) | 0x80;
    out.push(rest & 0x7f);
  }

  return Buffer.from(out);
}

/**
 * 300 blobs, a tree naming them, a commit of the tree, and an ofs-delta on the first blob that
 * makes another: 303 objects, handing on 306 byte vectors, none empty (each object's body, the
 * tree's and the commit's bytes, and the delta's own body).
 */
function pack(): Buffer {
  const blobs = Array.from({ length: 300 }, (_, i) => Buffer.from(`blob number ${i}, a line long enough to copy\n`));
  const tree = Buffer.concat(blobs.map((b, i) => Buffer.concat([Buffer.from(`100644 f${String(i).padStart(3, "0")}\0`), id("blob", b)])));
  const commit = Buffer.from(`tree ${id("tree", tree).toString("hex")}\nauthor a <a> 0 +0000\ncommitter a <a> 0 +0000\n\nm\n`);
  const first = blobs[0] ?? Buffer.alloc(0);
  // The first blob's size, the result's, copy its bytes, then insert "!".
  const delta = Buffer.from([first.length, first.length + 1, 0x90, first.length, 1, 0x21]);
  const entries: Buffer[] = [];
  let firstAt = 0;

  for (const [type, data] of [...blobs.map((b): [number, Buffer] => [3, b]), [2, tree], [1, commit]] satisfies [number, Buffer][]) {
    if (data === first) firstAt = 12 + entries.reduce((n, e) => n + e.length, 0);

    entries.push(head(type, data.length), deflateSync(data));
  }

  const deltaAt = 12 + entries.reduce((n, e) => n + e.length, 0);
  const distance = deltaAt - firstAt;
  // An ofs-delta's distance back, as git writes it: 7 bits a byte, highest first, each but the last less one.
  const back = [distance & 0x7f];

  for (let rest = Math.floor(distance / 128); rest > 0; rest = Math.floor(rest / 128)) back.unshift(((rest - 1) & 0x7f) | 0x80);

  entries.push(head(6, delta.length), Buffer.from(back), deflateSync(delta));

  const header = Buffer.from([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0x01, 0x2f]);
  const body = Buffer.concat([header, ...entries]);

  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

test("a step of 303 objects allocates in Rust, beside the core, one box of 16 bytes for each of the 306 byte vectors it hands out, and nothing else", { skip }, () => {
  if (!addon) return;

  const reader = new addon.PackIngest(WIDE, pack());

  try {
    addon.recount();

    const batch: Batch = reader.step(MAX);
    const count = addon.recount();
    const vectors = batch.objects.flatMap((o) => [o.body, o.delta?.body, o.data]).filter((b) => b !== undefined && b.length > 0);

    assert.deepEqual({ objects: batch.objects.length, next: batch.next, vectors: vectors.length, allocated: count.allocated }, { objects: 303, next: { done: 303 }, vectors: 306, allocated: 306 * 16 });
  } finally {
    reader.close();
  }
});
