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
  SelectWalk: typeof import("../index.js").SelectWalk;
  readPush: typeof import("../index.js").readPush;
  readFetchV2: typeof import("../index.js").readFetchV2;
  refsWanted: typeof import("../index.js").refsWanted;
  readFetchV1: typeof import("../index.js").readFetchV1;
  advertisement: typeof import("../index.js").advertisement;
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

  const bytes = pack();
  const reader = new addon.PackIngest(WIDE, bytes);

  try {
    addon.recount();

    const batch: Batch = reader.step(bytes, MAX);
    const count = addon.recount();
    const vectors = batch.objects.flatMap((o) => [o.body, o.delta?.body, o.data]).filter((b) => b !== undefined && b.length > 0);

    assert.deepEqual({ objects: batch.objects.length, next: batch.next, vectors: vectors.length, allocated: count.allocated }, { objects: 303, next: { done: 303 }, vectors: 306, allocated: 306 * 16 });
  } finally {
    reader.close();
  }
});

test("a reader of a pack of 303 objects holds its index and no copy of the pack", { skip }, () => {
  if (!addon) return;

  const bytes = pack();

  addon.recount();

  const reader = new addon.PackIngest(WIDE, bytes);
  const count = addon.recount();

  const held = count.allocated - count.freed;

  reader.close();
  // A copy of the pack alone would hold its length; the index is 56 bytes an entry.
  assert.ok(held >= 303 * 56 && held < bytes.length, `${held} bytes held, a pack of ${bytes.length}`);
});

test("taking a 400-id batch allocates only the box for the handed-off vector", { skip }, () => {
  if (!addon) return;

  const ids = Buffer.from(Array.from({ length: 400 }, (_, i) => i.toString(16).padStart(40, "0")).join(""));
  const walk = new addon.SelectWalk({ maxBytes: MAX }, ids, Buffer.alloc(0), false);

  try {
    assert.equal(walk.step(400), "expand");
    addon.recount();

    const copy = walk.ids();
    const copied = addon.recount();
    const taken = walk.ids(true);
    const moved = addon.recount();

    assert.deepEqual(Buffer.from(taken), Buffer.from(copy));
    assert.deepEqual([copied.allocated, moved.allocated], [16_016, 16]);
    assert.equal(walk.ids().length, 0);
  } finally {
    walk.close();
  }
});

const pkt = (s: string) => Buffer.concat([Buffer.from((Buffer.byteLength(s) + 4).toString(16).padStart(4, "0")), Buffer.from(s)]);
const BOUND = { lines: 1 << 20, bytes: 2 ** 32 };
const ZERO = "0".repeat(40);
const A = "a".repeat(40);

test("reading requests and writing the advertisement allocate in Rust, beside the core, what they copy or list, the bound's two names and the service's, and nothing else", { skip }, () => {
  if (!addon) return;

  // 100 commands, each name 16 bytes, the first with 13 bytes of capabilities.
  const push = Buffer.concat([...Array.from({ length: 100 }, (_, i) => pkt(`${ZERO} ${A} refs/heads/b${String(i).padStart(4, "0")}${i === 0 ? "\0report-status" : ""}\n`)), Buffer.from("0000")]);
  const fetch = Buffer.concat([pkt("command=fetch\n"), Buffer.from("0001"), pkt(`want ${A}\n`), ...Array.from({ length: 256 }, () => pkt(`have ${A}\n`)), pkt("done\n"), Buffer.from("0000")]);
  const lsRefs = Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0000")]);
  const v1 = Buffer.concat([pkt(`want ${A} side-band-64k ofs-delta\n`), ...Array.from({ length: 100 }, () => pkt(`want ${A}\n`)), Buffer.from("0000"), pkt("done\n")]);
  // 100 refs, packed as the switch packs them, and HEAD.
  const refs = Buffer.from(Array.from({ length: 100 }, (_, i) => `${A}${ZERO}refs/heads/b${String(i).padStart(4, "0")}\0`).join(""));
  const head = Buffer.from(`${A}refs/heads/main`);

  const counted = (call: () => void) => {
    addon.recount();
    call();

    return addon.recount().allocated;
  };

  // Every call: the C strings napi's glue makes of the bound's names, "lines" and "bytes", 6
  // bytes each. A push: its list of commands, 72 bytes each (two optional ids of 21 bytes and a
  // vector's 24, aligned to 8), each name and the capabilities in a vector of their length, and
  // napi's box of 16 bytes for each of those 101 vectors handed out. A fetch's wants and haves
  // are the core's, moved out: none of them. An ls-refs' flags, a byte for each of 3 names, and
  // their box. A v0 fetch's 101 wants are the core's, moved out: none. An advertisement: the
  // String napi's glue makes of the service, its 15 bytes and a NUL; the list of the refs, grown a
  // ref at a time to 4, 8, ... 128 of 64 bytes (each growth a new allocation); and the box of the
  // advertisement's bytes. The core's own allocations are left out of each count.
  assert.deepEqual(
    {
      push: counted(() => void addon.readPush(BOUND, push)),
      fetch: counted(() => void addon.readFetchV2(BOUND, fetch)),
      wanted: counted(() => void addon.refsWanted(BOUND, lsRefs, Buffer.from("a\0b\0c\0"))),
      v1: counted(() => void addon.readFetchV1(BOUND, v1)),
      advertisement: counted(() => void addon.advertisement("git-upload-pack", false, head, refs)),
    },
    { push: 12 + 100 * 72 + 100 * 16 + 13 + 101 * 16, fetch: 12, wanted: 12 + 3 + 16, v1: 12, advertisement: 16 + 64 * (4 + 8 + 16 + 32 + 64 + 128) + 16 },
  );
});
