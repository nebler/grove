// Packs the bindings' tests build by hand: an entry's header, a pack of entries, and a large pack
// of incompressible blobs for the tests of what a binding holds.
import { createHash, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";

/** A pack entry's header: its kind and size, 4 bits then 7 a byte. */
export function entryHead(kind: number, size: number): Buffer {
  const out = [(kind << 4) | (size & 15)];

  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    out[out.length - 1] = (out.at(-1) ?? 0) | 0x80;
    out.push(rest & 0x7f);
  }

  return Buffer.from(out);
}

/** A pack of `entries`, each its header and body, with its count and checksum. */
export function packOf(entries: Buffer[][]): Buffer {
  const head = Buffer.from("PACK\0\0\0\x02\0\0\0\0", "latin1");

  head.writeUInt32BE(entries.length, 8);

  const body = Buffer.concat([head, ...entries.flat()]);

  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

/** 32 blobs under 1 MiB, stored without compression, so that the reader allocates its copy of the pack and each object once, at its size (a buffer grown step by step leaves blocks macOS's malloc keeps after they are freed); then, if `thin`, a delta on "hello", which no pack has. */
export function bigPack(thin: boolean): Buffer {
  const delta = Buffer.from([5, 12, 0x90, 5, 7, ...Buffer.from(", world")]);

  const blobs = Array.from({ length: 32 }, () => {
    const data = randomBytes((1 << 20) - 64);

    return [entryHead(3, data.length), deflateSync(data, { level: 0 })];
  });

  return packOf(thin ? [...blobs, [entryHead(7, delta.length), createHash("sha1").update("blob 5\0hello").digest(), deflateSync(delta)]] : blobs);
}
