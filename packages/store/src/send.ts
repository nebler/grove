// The pack a fetch gets, in four steps (`send`):
//   1. Refuse a want no ref reaches (select.ts).
//   2. Choose the objects, and the tags of them if asked, and
//   3. plan the pack: which objects go as the delta they were pushed as, and in what order
//      (format/selected.ts).
//   4. Stream it: each object's stored bytes, read a run (RUN_BYTES) at a time, behind its
//      header (format/pack-write.ts). Nothing is inflated or compressed again.
// No gc runs until the pack is sent: Repository.send holds its share of the lock until then.
import { type Db, runs } from "./db.js";
import { InputError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import type { PackEntry } from "./format/pack.js";
import { packStream } from "./format/pack-write.js";
import { type Entry, selected } from "./format/selected.js";
import { closeOnStreamEnd } from "./stream.js";
import { unreachable } from "./select.js";
import type { Log } from "./seams.js";

/** What the client said it accepts in a pack. */
export interface SendOptions {
  /** ofs-delta: a delta may name its base by its distance back in the pack. */
  ofs: boolean;
  /** thin-pack: a delta's base may be an object the client already has. */
  thin: boolean;
  /** include-tag: annotated tags pointing at objects sent come along. */
  includeTag?: boolean;
}

export interface PackStream {
  objects: number;
  deltas: number;
  /** The packfile, in chunks. */
  chunks: AsyncGenerator<Buffer>;
}

/** The pack of what `wants` reach beyond the `common` commits the client has; InputError ("not our ref") for a want no ref reaches. */
export async function send(d: Db, log: Log, wants: string[], common: string[], opts: SendOptions): Promise<PackStream> {
  const t = performance.now();

  const stray = await unreachable(d, wants);

  if (stray !== undefined) throw new InputError(`not our ref ${stray}`);

  const planned = await selected(d, wants, common, { includeTag: opts.includeTag ?? false, thin: opts.thin });

  // From here the plan is open: whatever fails before the stream is handed back closes it.
  return withHandle(planned.close, (keepOpen) => {
    log.info("fetch planned", { objects: planned.objects, deltas: planned.deltas, common: common.length, ms: Math.round(performance.now() - t) });

    const pack = { objects: planned.objects, deltas: planned.deltas, chunks: closeOnStreamEnd(() => packStream(planned.objects, entriesOf(d, planned.parts()), opts.ofs), planned.close) };

    keepOpen();

    return pack;
  });
}

/**
 * The pack's entries in plan order, a part (READ_BATCH_IDS) at a time: one query each for the objects
 * and the deltas brings their sizes and the small ones' bytes; the larger ones are read a run at a
 * time.
 */
async function* entriesOf(d: Db, parts: Iterable<Entry[]>): AsyncGenerator<PackEntry> {
  for (const part of parts) {
    const objects = await d.lookUpToSend("objects", part.flatMap((e) => (e.base === undefined ? [e.oid] : [])));
    const deltas = await d.lookUpToSend("deltas", part.flatMap((e) => (e.base === undefined ? [] : [e.oid])));
    const ready = new Map([...objects.ready, ...deltas.ready].map((e) => [e.oid, e]));
    const later = new Map([...objects.later, ...deltas.later].map((s) => [s.oid, s]));
    const base = new Map(part.map((e) => [e.oid, e.base]));

    for (const run of runs(part.map((e) => e.oid), (o) => later.get(o)?.stored ?? 0)) {
      const large = run.flatMap((o) => later.get(o) ?? []);

      for await (const o of d.objectsToSend(large.filter((s) => base.get(s.oid) === undefined))) ready.set(o.oid, o);

      for (const [oid, delta] of await d.deltas(large.filter((s) => base.get(s.oid) !== undefined))) ready.set(oid, { oid, ...delta });

      for (const oid of run) {
        yield ready.get(oid) ?? missing(oid);
        ready.delete(oid);
      }
    }
  }
}

const missing = (oid: string): never => {
  throw new Error(`missing object ${oid}`);
};
