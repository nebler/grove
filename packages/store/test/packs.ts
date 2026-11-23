import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { type Lookup, type PackLimits, type PackStore, type Sink, ingestPack } from "../src/format/ingest.js";
import type { Meter } from "../src/meter.js";
import { bytesOf } from "../src/receive.js";

export function memoryStore(): PackStore & { bytes(): Buffer } {
  const parts: Buffer[] = [];

  return {
    append: async (bytes) => void parts.push(Buffer.from(bytes)),
    read: async (at, len) => Buffer.concat(parts).subarray(at, at + len),
    bytes: () => Buffer.concat(parts),
  };
}

export async function ingestBuffer(pack: Buffer, lookup: Lookup, sink: Sink, limits: PackLimits, meter: Meter): Promise<number> {
  return (await ingestPack(bytesOf(pack), memoryStore(), lookup, sink, limits, meter)).objects;
}

export function pack(entries: Buffer[][]): Buffer {
  const head = Buffer.alloc(12);

  head.write("PACK");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);

  const body = Buffer.concat([head, ...entries.flat()]);

  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

export function entryHead(kind: number, size: number): Buffer {
  const out = [(kind << 4) | (size & 15)];

  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    out[out.length - 1] = (out.at(-1) ?? 0) | 0x80;
    out.push(rest & 0x7f);
  }

  return Buffer.from(out);
}

export function varint(n: number): number[] {
  const out: number[] = [];

  for (let rest = n; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) return [...out, rest];

    out.push((rest & 0x7f) | 0x80);
  }
}

export function ofsBytes(distance: number): Buffer {
  const out = [distance & 0x7f];

  for (let rest = Math.floor(distance / 128); rest > 0; rest = Math.floor((rest - 1) / 128)) out.unshift(((rest - 1) & 0x7f) | 0x80);

  return Buffer.from(out);
}

export const blobEntry = (data: Buffer) => [entryHead(3, data.length), deflateSync(data)];

export function appendDelta(baseSize: number, extra: Buffer): Buffer {
  const copy = baseSize ? [0x80 | 0x10 | 0x20, baseSize & 0xff, baseSize >> 8] : [];

  return Buffer.from([...varint(baseSize), ...varint(baseSize + extra.length), ...copy, extra.length, ...extra]);
}
