// Packs made by hand, for the tests of what a hostile one costs: git would never write these.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

/** A pack of `entries` (each its header and body), with its count and trailer. */
export function pack(entries: Buffer[][]): Buffer {
  const head = Buffer.alloc(12);

  head.write("PACK");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);

  const body = Buffer.concat([head, ...entries.flat()]);

  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

/** A pack entry's header: its kind and size, 4 bits then 7 a byte. */
export function entryHead(kind: number, size: number): Buffer {
  const out = [(kind << 4) | (size & 15)];

  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    out[out.length - 1] = (out.at(-1) ?? 0) | 0x80;
    out.push(rest & 0x7f);
  }

  return Buffer.from(out);
}

/** A git varint, 7 bits a byte. */
export function varint(n: number): number[] {
  const out: number[] = [];

  for (let rest = n; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) return [...out, rest];

    out.push((rest & 0x7f) | 0x80);
  }
}

/** An ofs-delta's distance back to its base, as git encodes it. */
export function ofsBytes(distance: number): Buffer {
  const out = [distance & 0x7f];

  for (let rest = Math.floor(distance / 128); rest > 0; rest = Math.floor(rest / 128)) out.unshift(((rest - 1) & 0x7f) | 0x80);

  return Buffer.from(out);
}

/** A whole blob entry. */
export const blobEntry = (data: Buffer) => [entryHead(3, data.length), deflateSync(data)];

/** A delta that copies all of a base of `baseSize` (at most 64 KiB) and adds `extra`. */
export function appendDelta(baseSize: number, extra: Buffer): Buffer {
  const copy = baseSize ? [0x80 | 0x10 | 0x20, baseSize & 0xff, baseSize >> 8] : [];

  return Buffer.from([...varint(baseSize), ...varint(baseSize + extra.length), ...copy, extra.length, ...extra]);
}
