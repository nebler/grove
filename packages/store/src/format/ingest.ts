import { BASE_BYTES, NO_LIMIT_BYTES, STEP_BYTES } from "../limits.js";
import { LimitError } from "../errors.js";
import type { Meter } from "../meter.js";
import { type Addon, addon, asBuffer, bytesLimit, withHandle, objectsLimit, rustCall } from "./addon.js";
import type { ObjectType } from "./objects.js";
import type { StoredDelta, StoredObject } from "./pack.js";

export interface PackLimits {
  maxObjectBytes: number;
  maxObjects: number;
}

export interface Resolved {
  type: ObjectType;
  data: Buffer;
}

export type Lookup = (oid: string) => Promise<Resolved | null>;

export type Sink = (o: StoredObject, delta: StoredDelta | undefined, data: Buffer) => Promise<void>;

type IngestPack = (pack: Buffer, lookup: Lookup, sink: Sink, limits: PackLimits, meter: Meter) => Promise<number>;



export function coreLimits(limits: PackLimits, meter: Meter) {
  return {
    maxPackBytes: NO_LIMIT_BYTES,
    maxObjectBytes: bytesLimit(limits.maxObjectBytes),
    maxObjects: objectsLimit(limits.maxObjects),
    maxTotalBytes: bytesLimit(meter.left("bytes")),
    maxBaseBytes: BASE_BYTES,
  };
}

const yielded = () => new Promise<void>((resolve) => setImmediate(resolve));

const NO_DATA = Buffer.alloc(0);

type Outcome<T> = { threw: false; value: T } | { threw: true; error: unknown };

function outcome<T>(call: () => T): Outcome<T> {
  try {
    return { threw: false, value: call() };
  } catch (error) {
    return { threw: true, error };
  }
}

export function rustIngestPack(binding: Pick<Addon, "PackIngest">): IngestPack {
  return async (pack, lookup, sink, limits, meter) => {
    const readerCall = <T>(call: () => T): T => {
      try {
        return rustCall(call);
      } catch (e) {
        if (e instanceof LimitError && "code" in e && e.code === "pack.total_too_large") throw Object.assign(meter.exhausted("bytes", e), { code: e.code });

        throw e;
      }
    };

    const reader = readerCall(() => new binding.PackIngest(coreLimits(limits, meter), pack));
    const close = () => readerCall(() => reader.close());

    return withHandle(close, async () => {
      await yielded();

      let metered = 0;

      const charged = <T>(call: () => T, charge: "fromReader" | "alreadyChargedByLookup" = "fromReader"): T => {
        const result = outcome(() => readerCall(call));
        const now = outcome(() => readerCall(() => reader.charged()));

        if (!now.threw) {
          if (charge === "fromReader") meter.charge("bytes", now.value - metered);

          metered = now.value;
        }

        if (result.threw) throw result.error;

        if (now.threw) throw now.error;

        return result.value;
      };

      for (;;) {
        const { objects, next } = charged(() => reader.step(pack, STEP_BYTES));

        await yielded();

        for (const o of objects) {
          const z = asBuffer(o.body);
          const delta = o.delta ? { base: o.delta.base, size: o.delta.size, z: asBuffer(o.delta.body) } : undefined;

          await sink({ oid: o.id, type: o.kind, size: o.size, z }, delta, o.data ? asBuffer(o.data) : NO_DATA);
        }

        if ("done" in next) return next.done;

        if ("need" in next) {
          const base = await lookup(next.need);

          if (base) charged(() => reader.giveBase(base.type, base.data), "alreadyChargedByLookup");
          else charged(() => reader.noBase());
        }
      }
    });
  };
}

export const ingestPack: IngestPack = rustIngestPack(addon);
