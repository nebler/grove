// Git's deltas: a result made of copies from a base object and inserted bytes.

export interface Varint {
  value: number;
  /** Where the next byte after it is. */
  next: number;
}

/** Reads a git varint (7 bits per byte, little-endian) at `p`. */
export function readVarint(b: Buffer, p: number): Varint {
  let value = 0;
  let shift = 0;
  let c;

  do {
    c = b.readUInt8(p++);
    value += (c & 0x7f) * 2 ** shift;
    shift += 7;
  } while (c & 0x80);

  return { value, next: p };
}

/** Builds the object a delta describes from its base. */
export function applyDelta(base: Buffer, delta: Buffer): Buffer {
  const src = readVarint(delta, 0);

  if (src.value !== base.length) throw new Error("delta base size mismatch");

  const dst = readVarint(delta, src.next);
  const out = Buffer.alloc(dst.value);
  let p = dst.next;
  let o = 0;

  while (p < delta.length) {
    const op = delta.readUInt8(p++);

    if (op & 0x80) {
      let off = 0;
      let size = 0;

      for (let i = 0; i < 4; i++) if (op & (1 << i)) off += delta.readUInt8(p++) * 2 ** (8 * i);

      for (let i = 0; i < 3; i++) if (op & (1 << (4 + i))) size += delta.readUInt8(p++) * 2 ** (8 * i);

      if (size === 0) size = 0x10000;

      if (off + size > base.length || o + size > out.length) throw new Error("delta copy out of range");

      base.copy(out, o, off, off + size);
      o += size;
    } else if (op) {
      if (p + op > delta.length || o + op > out.length) throw new Error("delta insert out of range");

      delta.copy(out, o, p, p + op);
      o += op;
      p += op;
    } else throw new Error("bad delta op 0");
  }

  if (o !== out.length) throw new Error("delta result size mismatch");

  return out;
}
