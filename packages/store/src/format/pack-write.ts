import { createHash } from "node:crypto";
import { type PackEntry, OFS_DELTA, PACK_HEADER_BYTES, REF_DELTA, TYPE_NUM } from "./pack.js";

export function entryHeader(kind: number, size: number): Buffer {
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

export function ofsBytes(distance: number): Buffer {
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

export function packHeader(count: number): Buffer {
  const header = Buffer.alloc(PACK_HEADER_BYTES);

  header.write("PACK", 0, "ascii");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(count, 8);

  return header;
}

export async function* packStream(count: number, entries: AsyncIterable<PackEntry & { isBase: boolean }>, ofs = true): AsyncGenerator<Buffer> {
  const sha = createHash("sha1");
  const header = packHeader(count);

  sha.update(header);
  yield header;

  let offsets: Map<string, number> | undefined;
  let pos = 12;
  let n = 0;

  for await (const o of entries) {
    const h = packEntryHeader(o, offsets, pos);

    if (ofs && o.isBase) (offsets ??= new Map()).set(o.oid, pos);
    sha.update(h);
    sha.update(o.z);
    pos += h.length + o.z.length;
    yield h;
    yield o.z;
    n++;
  }

  if (n !== count) throw new Error(`pack: promised ${count} objects, wrote ${n}`);

  yield sha.digest();
}
