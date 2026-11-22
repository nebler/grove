import { type Db, runs } from "./db.js";
import { InputError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import type { PackEntry } from "./format/pack.js";
import { packStream } from "./format/pack-write.js";
import { type Entry, selected } from "./format/selected.js";
import { closeOnStreamEnd } from "./stream.js";
import { unreachable } from "./select.js";
import type { Log } from "./seams.js";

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
  for (const part of parts) {
    const objects = await d.lookUpToSend("objects", part.flatMap((e) => (e.base === undefined ? [e.oid] : [])));
    const deltas = await d.lookUpToSend("deltas", part.flatMap((e) => (e.base === undefined ? [] : [e.oid])));
    const ready = new Map([...objects.ready, ...deltas.ready].map((e) => [e.oid, e]));
    const later = new Map([...objects.later, ...deltas.later].map((s) => [s.oid, s]));
    const plan = new Map(part.map((e) => [e.oid, e]));

    for (const run of runs(part.map((e) => e.oid), (o) => later.get(o)?.stored ?? 0)) {
      const large = run.flatMap((o) => later.get(o) ?? []);

      for await (const o of d.objectsToSend(large.filter((s) => plan.get(s.oid)?.base === undefined))) ready.set(o.oid, o);

      for (const [oid, delta] of await d.deltas(large.filter((s) => plan.get(s.oid)?.base !== undefined))) ready.set(oid, { oid, ...delta });

      for (const oid of run) {
        yield { ...(ready.get(oid) ?? missing(oid)), isBase: plan.get(oid)?.isBase ?? false };
        ready.delete(oid);
      }
    }
  }
}

const missing = (oid: string): never => {
  throw new Error(`missing object ${oid}`);
};
