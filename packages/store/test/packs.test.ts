// What a pushed pack makes grove compute is bounded before it is done (design.md, invariant 5):
// its inflated size in all, the delta bases it holds at once, and the order its deltas resolve in.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { LimitError } from "../src/errors.js";
import { hashObject } from "../src/format/objects.js";
import { ingestPack } from "../src/format/switch.js";
import { appendDelta, blobEntry, entryHead, ofsBytes, pack, varint } from "./packs.js";
import { pushMeter } from "../src/meter.js";

const limits = { maxObjectBytes: 32 << 20, maxObjects: 50_000 };

/** Ingests `p`, with no base outside it; the objects handed on, in order, or the error. */
async function ingest(p: Buffer): Promise<{ handed: number; order: string[]; error?: unknown }> {
  const order: string[] = [];

  try {
    await ingestPack(p, async () => null, async (o) => {
      order.push(o.oid);
    }, limits, pushMeter());

    return { handed: order.length, order };
  } catch (error) {
    return { handed: order.length, order, error };
  }
}

describe("a pushed pack's bounds", () => {
  it("40 honest entries of 32 MiB of zeros (1.25 GiB from 1.3 MB) are refused at 1 GiB inflated, before any object is handed on", async () => {
    const zeros = deflateSync(Buffer.alloc(32 << 20));
    const r = await ingest(pack(Array.from({ length: 40 }, () => [entryHead(3, 32 << 20), zeros])));

    // "the request inflates to over 1024 MiB" in the TypeScript's words, "the pack costs over 1024 MiB to read" in the Rust's.
    assert.ok(r.error instanceof LimitError && /over 1024 MiB/.test(r.error.message), String(r.error));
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

  it("8,000 ref-deltas in a chain, sent last first, each resolve once, right after their base: linear work", async () => {
    let data = Buffer.from("x");
    const base = blobEntry(data);
    const deltas: Buffer[][] = [];
    const chain = [hashObject("blob", data)];

    for (let i = 0; i < 8000; i++) {
      const delta = appendDelta(data.length, Buffer.from("y"));
      const oid = hashObject("blob", data);

      deltas.push([entryHead(7, delta.length), Buffer.from(oid, "hex"), deflateSync(delta)]);
      data = Buffer.concat([data, Buffer.from("y")]);
      chain.push(hashObject("blob", data));
    }

    const inOrder = await ingest(pack([base, ...deltas]));
    const reversed = await ingest(pack([...deltas.toReversed(), base]));

    assert.equal(inOrder.error, undefined);
    assert.equal(reversed.error, undefined);
    // Each delta is handed on once, as soon as the object before it in the chain is: none waits for a second look.
    assert.deepEqual(inOrder.order, chain);
    assert.deepEqual(reversed.order, chain);
  });
});
