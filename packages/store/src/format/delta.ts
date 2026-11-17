// Git's deltas: a result made of copies from a base object and inserted bytes.

export interface Varint {
  value: number;
  /** Where the next byte after it is. */
  next: number;
}

// 8 bytes hold 56 bits, past any size JavaScript counts exactly (2^53); a longer varint is
// refused before its sum can become Infinity, and Infinity times a zero byte NaN.
const VARINT_BYTES = 8;

/** Reads a git varint (7 bits per byte, little-endian) at `p`: a safe integer, or an Error. */
export function readVarint(b: Buffer, p: number): Varint {
  let value = 0;

  for (let i = 0; i < VARINT_BYTES; i++) {
    const c = b.readUInt8(p++);

    value += (c & 0x7f) * 2 ** (7 * i);

    if (!(c & 0x80)) {
      if (!Number.isSafeInteger(value)) throw new Error(`delta size ${value} past 2^53`);

      return { value, next: p };
    }
  }

  throw new Error(`delta size varint over ${VARINT_BYTES} bytes`);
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
