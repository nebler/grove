import { READ_BATCH_IDS, SEND_WINDOW_OBJECTS } from "./limits.js";
import { createHash } from "node:crypto";
import { type Db, type Sendable, type StoredCopy, runs } from "./db.js";
import { InputError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import { type PackEntry, PACK_HEADER_BYTES, PACK_TRAILER_BYTES, TYPE_NUM } from "./format/pack.js";
import { entryHeader, ofsBytes, packHeader, packStream } from "./format/pack-write.js";
import { entryHead } from "./packs.js";
import { type Entry, selected } from "./format/selected.js";
import { closeOnStreamEnd } from "./stream.js";
import { unreachable } from "./select.js";
import type { Log } from "./seams.js";
import { chunks } from "./sql.js";

export interface SendOptions {
  ofs: boolean;
  thin: boolean;
  includeTag?: boolean;
}

export interface PackStream {
  objects: number;
  chunks: AsyncGenerator<Buffer>;
}

export async function send(d: Db, log: Log, wants: string[], common: string[], opts: SendOptions): Promise<PackStream> {
  const t = performance.now();

  const stray = await unreachable(d, wants);

  if (stray !== undefined) throw new InputError(`not our ref ${stray}`);

  const copy = common.length === 0 && opts.ofs ? await d.storedCopy(wants) : undefined;

  if (copy) {
    log.info("fetch planned", { objects: copy.objects, packs: copy.packs.length, stored: true, ms: Math.round(performance.now() - t) });

    return { objects: copy.objects, chunks: storedPack(d, copy) };
  }

  const planned = await selected(d, wants, common, { includeTag: opts.includeTag ?? false, thin: opts.thin });

  return withHandle(planned.close, (keepOpen) => {
    log.info("fetch planned", { objects: planned.objects, deltas: planned.deltas, common: common.length, ms: Math.round(performance.now() - t) });

    const pack = { objects: planned.objects, chunks: closeOnStreamEnd(() => packStream(planned.objects, entriesOf(d, planned.parts()), opts.ofs && planned.deltas > 0), planned.close) };

    keepOpen();

    return pack;
  });
}

async function* entriesOf(d: Db, parts: Iterable<Entry[]>): AsyncGenerator<PackEntry & { isBase: boolean }> {
  for (const window of windows(parts, SEND_WINDOW_OBJECTS)) {
    const found = new Map<string, Sendable>();

    for (const part of chunks(window, READ_BATCH_IDS)) for (const [oid, s] of await d.toSend(part.map((e) => e.oid))) found.set(oid, s);

    const placed = window.map((e) => ({ e, s: found.get(e.oid) ?? missing(e.oid) }));
    const packed = placed.filter((p) => p.s.packed).sort((a, b) => byLocation(a.s, b.s));
    const bases = new Map(window.map((e) => [e.oid, e.base]));

    for (const part of chunks([...packed, ...placed.filter((p) => !p.s.packed)], READ_BATCH_IDS)) {
      for (const run of runs(part, (p) => p.s.stored)) {
        const ready = await readyToSend(d, run.map((p) => p.e), found, bases);

        for (const { e } of run) yield { ...(ready.get(e.oid) ?? missing(e.oid)), isBase: e.isBase };
      }
    }
  }
}

function* windows(parts: Iterable<Entry[]>, size: number): Generator<Entry[]> {
  let window: Entry[] = [];

  for (const part of parts) {
    for (const e of part) window.push(e);

    if (window.length >= size) {
      yield window;
      window = [];
    }
  }

  if (window.length) yield window;
}

const byLocation = (a: Sendable, b: Sendable) => (a.packed?.pack ?? 0) - (b.packed?.pack ?? 0) || (a.packed?.at ?? 0) - (b.packed?.at ?? 0);

async function readyToSend(d: Db, run: Entry[], found: Map<string, Sendable>, bases: Map<string, string | undefined>): Promise<Map<string, PackEntry>> {
  const loose = run.filter((e) => !found.get(e.oid)?.packed);
  const packed = run.flatMap((e) => found.get(e.oid)?.packed ? [found.get(e.oid) ?? missing(e.oid)] : []);
  const objects = await d.lookUpToSend("objects", loose.flatMap((e) => (e.base === undefined ? [e.oid] : [])));
  const deltas = await d.lookUpToSend("deltas", loose.flatMap((e) => (e.base === undefined ? [] : [e.oid])));
  const ready = new Map<string, PackEntry>([...objects.ready, ...deltas.ready].map((e) => [e.oid, e]));

  for await (const o of d.objectsToSend(objects.later)) ready.set(o.oid, o);

  for (const [oid, delta] of await d.deltas(deltas.later)) ready.set(oid, { oid, ...delta });

  for await (const e of d.packedToSend(packed, bases)) ready.set(e.oid, e);

  return ready;
}

async function* storedPack(d: Db, copy: StoredCopy): AsyncGenerator<Buffer> {
  const sha = createHash("sha1");
  let written = 0;

  const hashed = (b: Buffer) => {
    sha.update(b);

    return b;
  };

  yield hashed(packHeader(copy.objects));

  for (const p of copy.packs) {
    if (p.rows === p.count) {
      for await (const b of d.storedBytes(p.id, PACK_HEADER_BYTES, p.bytes - PACK_TRAILER_BYTES)) yield hashed(b);

      written += p.rows;
      continue;
    }

    for await (const entry of spliced(d, p.id)) {
      yield hashed(entry);
      written++;
    }
  }

  for await (const o of d.looseUpTo(copy.lastLoose)) {
    yield hashed(entryHeader(TYPE_NUM[o.type], o.size));
    yield hashed(o.z);
    written++;
  }

  if (written !== copy.objects) throw new Error(`pack: promised ${copy.objects} objects, wrote ${written}`);

  yield sha.digest();
}

async function* spliced(d: Db, pack: number): AsyncGenerator<Buffer> {
  const shifts: { at: number; removed: number }[] = [];
  let removed = 0;
  let next = PACK_HEADER_BYTES;

  for await (const page of d.entryRows(pack)) {
    for (const run of runs(page, (r) => r.len)) {
      const stored = await d.storedEntries(run.map((r) => ({ pack, at: r.at, len: r.len, baseAt: r.baseAt, base: null })));

      for (const [i, r] of run.entries()) {
        if (r.at !== next) {
          removed += r.at - next;
          shifts.push({ at: r.at, removed });
        }

        if (!r.baseStored) throw new Error(`the delta at ${r.at} of pack ${pack} has no base entry to send`);

        const entry = stored[i] ?? missing(`${pack}:${r.at}`);
        const sent = r.baseAt === null ? entry : withDistance(entry, r.at - removed - (r.baseAt - removedBefore(shifts, r.baseAt)));

        if (sent.length !== entry.length) {
          removed += entry.length - sent.length;
          shifts.push({ at: r.at + r.len, removed });
        }

        next = r.at + r.len;
        yield sent;
      }
    }
  }
}

function removedBefore(shifts: { at: number; removed: number }[], at: number): number {
  let [lo, hi] = [0, shifts.length];

  while (lo < hi) {
    const mid = (lo + hi) >> 1;

    if ((shifts[mid]?.at ?? 0) <= at) lo = mid + 1;
    else hi = mid;
  }

  return shifts[lo - 1]?.removed ?? 0;
}

function withDistance(entry: Buffer, distance: number): Buffer {
  let sizeEnd = 1;

  while ((entry[sizeEnd - 1] ?? 0) & 0x80) sizeEnd++;

  return Buffer.concat([entry.subarray(0, sizeEnd), ofsBytes(distance), entry.subarray(entryHead(entry).payload)]);
}

const missing = (oid: string): never => {
  throw new Error(`missing object ${oid}`);
};
