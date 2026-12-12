import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { LimitError } from "../src/errors.js";
import { hashObject } from "../src/format/addon.js";
import { ingestPack } from "../src/format/ingest.js";
import { bytesOf } from "../src/receive.js";
import { appendDelta, blobEntry, entryHead, ingestBuffer, memoryStore, ofsBytes, pack, varint } from "./packs.js";
import { pushMeter } from "../src/meter.js";
import { Git } from "./oracle.js";

const limits = { maxObjectBytes: 32 << 20, maxObjects: 50_000 };

async function ingest(p: Buffer): Promise<{ handed: number; order: string[]; error?: unknown }> {
  const order: string[] = [];

  try {
    await ingestBuffer(p, async () => null, async (o) => {
      order.push(o.oid);
    }, limits, pushMeter());

    return { handed: order.length, order };
  } catch (error) {
    return { handed: order.length, order, error };
  }
}

describe("a pushed pack's bounds", () => {
  it("a commit larger than the 8 MiB step reaches JavaScript with the exact body Git stored", async () => {
    const git = new Git();

    try {
      const tree = git.run("mktree");
      const tip = git.bytes(Buffer.alloc(9 << 20, 97), "commit-tree", tree).toString().trim();
      const pack = git.bytes(Buffer.from(`${tip}\n`), "pack-objects", "--stdout");
      const handed: [string, Buffer | undefined][] = [];

      await ingestBuffer(pack, async () => null, (entry, data) => {
        handed.push([entry.oid, data]);

        return undefined;
      }, limits, pushMeter());

      assert.deepEqual(handed, [[tip, git.bytes(Buffer.alloc(0), "cat-file", "commit", tip)]]);
    } finally {
      git.remove();
    }
  });

  it("the reader waits for a pending write between two synchronous entries", async () => {
    const git = new Git();

    try {
      const ids = ["a", "b", "c"].map((text) => git.bytes(Buffer.from(text), "hash-object", "-w", "--stdin").toString().trim());
      const bytes = git.bytes(Buffer.from(ids.join("\n") + "\n"), "pack-objects", "--stdout", "--window=0");
      const events: string[] = [];

      const count = await ingestBuffer(bytes, async () => null, (entry) => {
        events.push(entry.oid);

        if (entry.oid === ids[1]) return Promise.resolve().then(() => { events.push("written"); });

        return undefined;
      }, limits, pushMeter());

      assert.deepEqual({ count, events }, { count: 3, events: [ids[0], ids[1], "written", ids[2]] });
    } finally {
      git.remove();
    }
  });

  it("40 honest entries of 32 MiB of zeros (1.25 GiB from 1.3 MB) are refused at 1 GiB inflated, before any object is handed on", async () => {
    const zeros = deflateSync(Buffer.alloc(32 << 20));
    const r = await ingest(pack(Array.from({ length: 40 }, () => [entryHead(3, 32 << 20), zeros])));

    assert.ok(r.error instanceof LimitError && /over 1024 MiB/.test(r.error.message), String(r.error));
    assert.equal(r.handed, 0);
  });

  it("9 delta bases of 30 MiB, each waiting for a delta after all of them, are each read back from the stored pack, never held at once", async () => {
    const bases = Array.from({ length: 9 }, (_, i) => blobEntry(Buffer.alloc(30 << 20, i)));
    const starts: number[] = [];
    let at = 12;

    for (const e of bases) {
      starts.push(at);
      at += Buffer.concat(e).length;
    }

    const deltas = starts.map((start, i) => {
      const delta = Buffer.from([...varint(30 << 20), ...varint(1), 1, 0x61 + i]);
      const entry = [entryHead(6, delta.length), ofsBytes(at - start), deflateSync(delta)];

      at += Buffer.concat(entry).length;

      return entry;
    });

    const read = await ingestPack(bytesOf(pack([...bases, ...deltas])), memoryStore(), async () => null, async () => {}, limits, pushMeter());

    assert.deepEqual(read, { objects: 18, rereads: 18, peakBaseBytes: 9 * (1 + 128) });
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
    assert.deepEqual(inOrder.order, chain);
    assert.deepEqual(reversed.order, chain);
  });
});
