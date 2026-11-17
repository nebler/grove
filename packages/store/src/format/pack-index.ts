// The first pass over a pushed pack: where each entry is, what it makes, and how many deltas
// use each base. Every entry is inflated once here, bounded by the size its header claims.
import { type ZlibOptions, inflateSync } from "node:zlib";
import { LimitError } from "../errors.js";
import type { Meter } from "../meter.js";
import { readVarint } from "./delta.js";
import { NUM_TYPE, OFS_DELTA, REF_DELTA } from "./pack.js";
import { bounded, inflateOptions } from "./zlib.js";

/** The most one pack entry, or what a delta makes, may be (the per-file limit), and how many a pack may hold. */
export interface PackLimits {
  maxObjectBytes: number;
  maxObjects: number;
}

export interface Entry {
  offset: number;
  kind: number;
  /** What the entry's zlib stream makes: the object, or for a delta the delta itself. */
  size: number;
  start: number;
  end: number;
  baseOffset?: number;
  baseOid?: string;
}

/** Where every entry of a pack is, and how many deltas use each base. */
export interface PackIndex {
  entries: Entry[];
  baseUses: Map<number, number>;
  baseOidUses: Map<string, number>;
}

interface InflateInfo {
  buffer: Buffer;
  engine: { bytesWritten: number; close(): void };
}

// With `info: true` zlib returns the engine beside the output (Node's zlib docs); @types/node
// only declares the Buffer, so the result is checked before use.
const inflateWithInfo: (b: Buffer, o: ZlibOptions & { info: true }) => Buffer | InflateInfo = inflateSync;

interface Inflated {
  /** Compressed bytes the stream took. */
  used: number;
  /** The size of the object an entry makes: its own, or for a delta its result's. */
  resultSize: number;
}

/** Inflates one zlib stream at the start of `b`, refusing one that makes more than `size` bytes. */
function inflatedLength(b: Buffer, size: number, delta: boolean): Inflated {
  const r = bounded(size, () => inflateWithInfo(b, { ...inflateOptions(size), info: true }));

  if (!("engine" in r)) throw new Error("zlib returned no engine info");

  const used = r.engine.bytesWritten;

  r.engine.close(); // otherwise each engine's native memory waits for the garbage collector

  if (r.buffer.length !== size) throw new Error(`pack entry inflates to ${r.buffer.length} bytes, its header says ${size}`);

  if (!delta) return { used, resultSize: size };

  const base = readVarint(r.buffer, 0);

  return { used, resultSize: readVarint(r.buffer, base.next).value };
}

const tooLarge = (size: number, limits: PackLimits) =>
  `an object of ${(size / 1048576).toFixed(1)} MiB, over the limit of ${limits.maxObjectBytes / 1048576} MiB per file`;

interface EntryHeader {
  e: Entry;
  /** Where the entry's zlib stream starts. */
  next: number;
}

// An entry's size and an ofs-delta's offset in at most 8 bytes: 53 bits or more, past any size
// or offset JavaScript counts exactly. A longer one is refused before it is summed.
const HEADER_BYTES = 8;

const tooLong = (offset: number) => new Error(`pack entry at ${offset}: a number over ${HEADER_BYTES} bytes`);

/** Reads an entry's header at `offset`: its kind and size, and where its base is for a delta. */
function readEntryHeader(pack: Buffer, offset: number): EntryHeader {
  let p = offset;
  let c = pack.readUInt8(p++);
  const kind = (c >> 4) & 7;
  let size = c & 15;

  for (let i = 1; c & 0x80; i++) {
    if (i === HEADER_BYTES) throw tooLong(offset);

    c = pack.readUInt8(p++);
    size += (c & 0x7f) * 2 ** (7 * i - 3);
  }

  const e: Entry = { offset, kind, size, start: 0, end: 0 };

  if (kind === OFS_DELTA) {
    c = pack.readUInt8(p++);
    let ofs = c & 0x7f;

    for (let i = 1; c & 0x80; i++) {
      if (i === HEADER_BYTES) throw tooLong(offset);

      c = pack.readUInt8(p++);
      ofs = (ofs + 1) * 128 + (c & 0x7f);
    }

    e.baseOffset = offset - ofs;

    if (e.baseOffset < 12) throw new Error(`ofs-delta at ${offset} points before the pack`);
  } else if (kind === REF_DELTA) {
    e.baseOid = pack.subarray(p, p + 20).toString("hex");
    p += 20;
  } else if (!NUM_TYPE.has(kind)) {
    throw new Error(`bad pack entry type ${kind} at ${offset}`);
  }

  return { e, next: p };
}

const count = <K>(uses: Map<K, number>, key: K) => uses.set(key, (uses.get(key) ?? 0) + 1);

/**
 * Indexes every entry, each inflated within the size its header claims and charged to the
 * meter before its second pass is done: its own size, and a delta's result's. That
 * bounds a push's CPU (each byte is inflated twice and a delta's result compressed again),
 * however small the pack. A 64 MiB pack of an ordinary repository makes 10 to 20 times its size
 * (expressjs/express: 11 MiB of packs, 158 MiB of objects).
 */
export function indexPack(pack: Buffer, entryCount: number, limits: PackLimits, meter: Meter): PackIndex {
  const entries: Entry[] = [];
  const baseUses = new Map<number, number>();
  const baseOidUses = new Map<string, number>();
  let p = 12;

  for (let i = 0; i < entryCount; i++) {
    const { e, next } = readEntryHeader(pack, p);

    if (!Number.isSafeInteger(e.size) || e.size > limits.maxObjectBytes) throw new LimitError(tooLarge(e.size, limits));

    meter.charge("bytes", e.size);

    // An entry ends before the trailer: its stream is read from the entries' bytes alone.
    const { used, resultSize } = inflatedLength(pack.subarray(next, pack.length - 20), e.size, e.kind >= OFS_DELTA);

    if (resultSize > limits.maxObjectBytes) throw new LimitError(tooLarge(resultSize, limits));

    if (e.kind >= OFS_DELTA) meter.charge("bytes", resultSize);

    if (e.baseOffset !== undefined) count(baseUses, e.baseOffset);

    if (e.baseOid !== undefined) count(baseOidUses, e.baseOid);

    e.start = next;
    e.end = next + used;
    p = e.end;
    entries.push(e);
  }

  // As git's index-pack: nothing between the last entry and the trailer.
  if (p !== pack.length - 20) throw new Error("pack has junk at the end");

  return { entries, baseUses, baseOidUses };
}
