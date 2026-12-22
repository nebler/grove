import { BASE_BYTES, FEED_BYTES, READ_BATCH_IDS, STEP_BYTES } from "../limits.js";
import { LimitError } from "../errors.js";
import type { Meter } from "../meter.js";
import { type Addon, addon, asBuffer, bytesLimit, withHandle, objectsLimit, rustCall } from "./addon.js";
import type { ObjectType } from "./objects.js";
import { unpackIds } from "./walk-wire.js";
import type { NewEntry } from "../packs.js";

export interface PackLimits {
  maxObjectBytes: number;
  maxObjects: number;
}

export interface Resolved {
  type: ObjectType;
  data: Buffer;
}

export type Upcoming = () => string[];

export type Lookup = (oid: string, upcoming: Upcoming) => Promise<Resolved | null>;

export type Sink = (o: NewEntry, data: Buffer | undefined) => Promise<void> | undefined;

export interface PackStore {
  append(bytes: Uint8Array): Promise<void>;
  read(at: number, len: number): Promise<Buffer>;
}

export interface Ingested {
  objects: number;
  rereads: number;
  peakBaseBytes: number;
}

type Batch = ReturnType<InstanceType<Addon["PackStream"]>["feed"]>;

type IngestPack = (body: AsyncIterable<Uint8Array>, store: PackStore, lookup: Lookup, sink: Sink, limits: PackLimits, meter: Meter) => Promise<Ingested>;

export function coreLimits(limits: PackLimits, meter: Meter) {
  return {
    maxPackBytes: bytesLimit(Infinity),
    maxObjectBytes: bytesLimit(limits.maxObjectBytes),
    maxObjects: objectsLimit(limits.maxObjects),
    maxTotalBytes: bytesLimit(meter.left("bytes")),
    maxBaseBytes: BASE_BYTES,
  };
}

const yielded = () => new Promise<void>((resolve) => setImmediate(resolve));

type Outcome<T> = { threw: false; value: T } | { threw: true; error: unknown };

function outcome<T>(call: () => T): Outcome<T> {
  try {
    return { threw: false, value: call() };
  } catch (error) {
    return { threw: true, error };
  }
}

export function rustIngestPack(binding: Pick<Addon, "PackStream">): IngestPack {
  return async (body, store, lookup, sink, limits, meter) => {
    const readerCall = <T>(call: () => T): T => {
      try {
        return rustCall(call);
      } catch (e) {
        if (e instanceof LimitError && "code" in e && e.code === "pack.total_too_large") throw Object.assign(meter.exhausted("bytes", e), { code: e.code });

        throw e;
      }
    };

    const stream = readerCall(() => new binding.PackStream(coreLimits(limits, meter)));
    const close = () => readerCall(() => stream.close());

    return withHandle(close, async () => {
      let metered = 0;

      const charged = <T>(call: () => T, charge: "fromReader" | "alreadyChargedByLookup" = "fromReader"): T => {
        const result = outcome(() => readerCall(call));
        const now = outcome(() => readerCall(() => stream.charged()));

        if (!now.threw) {
          if (charge === "fromReader") meter.charge("bytes", now.value - metered);

          metered = now.value;
        }

        if (result.threw) throw result.error;

        if (now.threw) throw now.error;

        return result.value;
      };

      const handOn = async (batch: Batch) => {
        for (const o of batch.objects) {
          const entry = { oid: o.id, type: o.kind, size: o.size, at: o.at, len: o.len, baseAt: "baseAt" in o ? o.baseAt : null, base: "baseId" in o ? o.baseId : null };

          const pending = sink(entry, o.data ? asBuffer(o.data) : undefined);

          if (pending) await pending;
        }
      };

      const answer = async (next: Batch["next"]): Promise<boolean> => {
        if ("read" in next) {
          const bytes = await store.read(next.read, next.len);

          charged(() => stream.read(bytes));

          return true;
        }

        if ("need" in next) {
          const base = await lookup(next.need, () => unpackIds(readerCall(() => stream.nextBases(READ_BATCH_IDS))));

          if (base) charged(() => stream.giveBase(base.type, base.data), "alreadyChargedByLookup");
          else charged(() => stream.noBase());

          return true;
        }

        return false;
      };

      for await (const chunk of body) {
        for (let from = 0; from < chunk.length; from += FEED_BYTES) {
          let rest = chunk.subarray(from, from + FEED_BYTES);
          let answered = false;

          while (rest.length || answered) {
            const batch = charged(() => stream.feed(rest, STEP_BYTES));

            await store.append(rest.subarray(0, batch.used));
            rest = rest.subarray(batch.used);
            await handOn(batch);
            answered = await answer(batch.next);
            await yielded();
          }
        }
      }

      for (;;) {
        const batch = charged(() => stream.finish(STEP_BYTES));

        await handOn(batch);

        if ("done" in batch.next) {
          const counts = readerCall(() => stream.counts());

          return { objects: batch.next.done, rereads: counts.rereads, peakBaseBytes: counts.peakBaseBytes };
        }

        await answer(batch.next);
        await yielded();
      }
    });
  };
}

export const ingestPack: IngestPack = rustIngestPack(addon);
