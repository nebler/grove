// Streaming the packs we send: stored objects and deltas are already compressed, so a pack is
// their bodies with headers and a checksum.
import { createHash } from "node:crypto";
import { type PackEntry, OFS_DELTA, REF_DELTA, TYPE_NUM } from "./pack.js";

function entryHeader(kind: number, size: number): Buffer {
  const head: number[] = [];
  let c = (kind << 4) | (size & 15);
  let rest = Math.floor(size / 16);

  while (rest) {
    head.push(c | 0x80);
    c = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }

  head.push(c);

  return Buffer.from(head);
}

/** An ofs-delta's distance to its base, in git's big-endian base-128 with the +1 per byte. */
function ofsBytes(distance: number): Buffer {
  const out = [distance & 127];
  let rest = Math.floor(distance / 128);

  while (rest) {
    rest--;
    out.unshift(128 | (rest & 127));
    rest = Math.floor(rest / 128);
  }

  return Buffer.from(out);
}

function packEntryHeader(o: PackEntry, offsets: Map<string, number> | undefined, pos: number): Buffer {
  if ("type" in o) return entryHeader(TYPE_NUM[o.type], o.size);

  const baseAt = offsets?.get(o.base);

  if (baseAt !== undefined) return Buffer.concat([entryHeader(OFS_DELTA, o.size), ofsBytes(pos - baseAt)]);

  return Buffer.concat([entryHeader(REF_DELTA, o.size), Buffer.from(o.base, "hex")]);
}

/**
 * Streams a packfile of `count` entries. A delta whose base was sent earlier in this pack is an
 * ofs-delta when `ofs` is allowed; otherwise it names its base (a ref-delta), which the caller
 * guarantees is in the pack or, for a thin pack, on the client.
 */
export async function* packStream(count: number, entries: AsyncIterable<PackEntry>, ofs = true): AsyncGenerator<Buffer> {
  const sha = createHash("sha1");
  const header = Buffer.alloc(12);

  header.write("PACK", 0, "ascii");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(count, 8);
  sha.update(header);
  yield header;

  // Where each entry starts, for ofs-deltas: an oid string and a number per object.
  const offsets = new Map<string, number>();
  let pos = 12;
  let n = 0;

  for await (const o of entries) {
    const h = packEntryHeader(o, ofs ? offsets : undefined, pos);

    offsets.set(o.oid, pos);
    sha.update(h);
    sha.update(o.z);
    pos += h.length + o.z.length;
    yield Buffer.concat([h, o.z]);
    n++;
  }

  if (n !== count) throw new Error(`pack: promised ${count} objects, wrote ${n}`);

  yield sha.digest();
}
