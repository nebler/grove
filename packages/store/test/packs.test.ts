// What a pushed pack makes grove compute is bounded before it is done (guarantees.md §2): its
// inflated size in all, the delta bases it holds at once, and the order its deltas resolve in.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { pushBudget } from "../src/budget.js";
import { LimitError } from "../src/errors.js";
import { hashObject } from "../src/format/objects.js";
import { ingestPack } from "../src/format/pack-read.js";
import { unlimited } from "../src/seams.js";
import { appendDelta, blobEntry, entryHead, ofsBytes, pack, varint } from "./packs.js";

const limits = { maxObjectBytes: 32 << 20 };

/** Ingests `p`, counting the objects handed on; the count, or the error. */
async function ingest(p: Buffer): Promise<{ handed: number; error?: unknown; ms: number }> {
  const t = performance.now();
  let handed = 0;

  try {
    await ingestPack(p, async () => null, async () => {
      handed++;
    }, limits, pushBudget({ ...unlimited, maxObjects: 50_000 }));

    return { handed, ms: performance.now() - t };
  } catch (error) {
    return { handed, error, ms: performance.now() - t };
  }
}

describe("a pushed pack's bounds", () => {
  it("40 honest entries of 32 MiB of zeros (1.25 GiB from 1.3 MB) are refused at 1 GiB inflated, before any object is handed on", async () => {
    const zeros = deflateSync(Buffer.alloc(32 << 20));
    const r = await ingest(pack(Array.from({ length: 40 }, () => [entryHead(3, 32 << 20), zeros])));

    assert.ok(r.error instanceof LimitError && /inflates to over 1024 MiB/.test(r.error.message), String(r.error));
    assert.equal(r.handed, 0);
  });

  it("9 delta bases of 30 MiB, each waiting for a delta at the end, are refused at 256 MiB held", async () => {
    const base = Buffer.alloc(30 << 20);
    const entries = Array.from({ length: 9 }, () => blobEntry(base));
    const starts: number[] = [];
    let at = 12;

    for (const e of entries) {
      starts.push(at);
      at += Buffer.concat(e).length;
    }

    // Each delta: a base of 30 MiB, a result of one inserted byte.
    const delta = Buffer.from([...varint(30 << 20), ...varint(1), 1, 0x78]);

    for (const start of starts) {
      const head = Buffer.concat([entryHead(6, delta.length), ofsBytes(at - start)]);

      const z = deflateSync(delta);

      entries.push([head, z]);
      at += head.length + z.length;
    }

    const r = await ingest(pack(entries));

    assert.ok(r.error instanceof LimitError && /over 256 MiB held at once/.test(r.error.message), String(r.error));
  });

  it("8,000 ref-deltas in a chain resolve in linear time: sent last first, as fast as in order (within 1.5x)", async () => {
    let data = Buffer.from("x");
    const base = blobEntry(data);
    const deltas: Buffer[][] = [];

    for (let i = 0; i < 8000; i++) {
      const delta = appendDelta(data.length, Buffer.from("y"));
      const oid = hashObject("blob", data);

      deltas.push([entryHead(7, delta.length), Buffer.from(oid, "hex"), deflateSync(delta)]);
      data = Buffer.concat([data, Buffer.from("y")]);
    }

    const inOrder = await ingest(pack([base, ...deltas]));
    const reversed = await ingest(pack([...deltas.toReversed(), base]));

    assert.equal(inOrder.error, undefined);
    assert.deepEqual([inOrder.handed, reversed.handed], [8001, 8001]);
    assert.ok(reversed.ms < 1.5 * inOrder.ms + 50, `in order ${Math.round(inOrder.ms)} ms, last first ${Math.round(reversed.ms)} ms`);
  });
});
