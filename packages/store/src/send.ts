import { READ_BATCH_IDS, SEND_WINDOW_OBJECTS } from "./limits.js";
import { type Db, type Sendable, runs } from "./db.js";
import { InputError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import type { PackEntry } from "./format/pack.js";
import { packStream } from "./format/pack-write.js";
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
  deltas: number;
  chunks: AsyncGenerator<Buffer>;
}

export async function send(d: Db, log: Log, wants: string[], common: string[], opts: SendOptions): Promise<PackStream> {
  const t = performance.now();

  const stray = await unreachable(d, wants);

  if (stray !== undefined) throw new InputError(`not our ref ${stray}`);

  const planned = await selected(d, wants, common, { includeTag: opts.includeTag ?? false, thin: opts.thin });

  return withHandle(planned.close, (keepOpen) => {
    log.info("fetch planned", { objects: planned.objects, deltas: planned.deltas, common: common.length, ms: Math.round(performance.now() - t) });

    const pack = { objects: planned.objects, deltas: planned.deltas, chunks: closeOnStreamEnd(() => packStream(planned.objects, entriesOf(d, planned.parts()), opts.ofs && planned.deltas > 0), planned.close) };

    keepOpen();

    return pack;
  });
}

async function* entriesOf(d: Db, parts: Iterable<Entry[]>): AsyncGenerator<PackEntry & { isBase: boolean }> {
  for (const window of windows(parts, SEND_WINDOW_OBJECTS)) {
    const found = new Map<string, Sendable>();

    for (const part of chunks(window, READ_BATCH_IDS)) for (const [oid, s] of await d.toSend(part.map((e) => e.oid))) found.set(oid, s);

    const stored = (e: Entry) => found.get(e.oid) ?? missing(e.oid);
    const packed = window.filter((e) => stored(e).packed).sort((a, b) => byLocation(stored(a), stored(b)));
    const bases = new Map(window.map((e) => [e.oid, e.base]));

    for (const part of chunks([...packed, ...window.filter((e) => !stored(e).packed)], READ_BATCH_IDS)) {
      for (const run of runs(part, (e) => stored(e).stored)) {
        const ready = await readyToSend(d, run, found, bases);

        for (const e of run) yield { ...(ready.get(e.oid) ?? missing(e.oid)), isBase: e.isBase };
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

const missing = (oid: string): never => {
  throw new Error(`missing object ${oid}`);
};
