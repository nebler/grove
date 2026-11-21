// Reading a pushed packfile through the Rust addon (`PackIngest`): the store's limits as the core
// takes them, event-loop yields between steps, meter accounting on every call, and guaranteed
// closing of the reader on every path.
import { LimitError } from "../errors.js";
import type { Meter } from "../meter.js";
import { type Addon, NO_LIMIT_BYTES, addon, asBuffer, bytesLimit, closeAfterError, objectsLimit, rustCall } from "./addon.js";
import type { ObjectType } from "./objects.js";
import type { StoredDelta, StoredObject } from "./pack.js";

/** The most one pack entry, or what a delta makes, may be (the per-file limit), and how many a pack may hold. */
export interface PackLimits {
  maxObjectBytes: number;
  maxObjects: number;
}

/** A base object fetched from the store for a thin pack's ref-delta. */
export interface Resolved {
  type: ObjectType;
  data: Buffer;
}

/** Looks up a thin pack's base outside the pack (out of quarantine). */
export type Lookup = (oid: string) => Promise<Resolved | null>;

/** What a pack's reading hands the store for each object (a blob's `data` is empty). */
export type Sink = (o: StoredObject, delta: StoredDelta | undefined, data: Buffer) => Promise<void>;

type IngestPack = (pack: Buffer, lookup: Lookup, sink: Sink, limits: PackLimits, meter: Meter) => Promise<number>;

/** The most delta base bytes a push's pack reading may hold in memory at once. */
export const BASE_BYTES = 128 << 20;

/**
 * What a step of the reading costs at most, its objects' bytes kept and inflated (or one object):
 * 8 MiB, the size at which receive.ts cuts its transactions (BATCH_BYTES).
 */
export const STEP_BYTES = 8 << 20;

/**
 * The core's limits for a read with the store's `limits` and `meter`: the per-file limit and the
 * count as configured, everything a read inflates within what the meter has left, and the bases
 * held at once within BASE_BYTES. The pack's own length is checked by receive.ts before it is read.
 */
export function coreLimits(limits: PackLimits, meter: Meter) {
  return {
    maxPackBytes: NO_LIMIT_BYTES,
    maxObjectBytes: bytesLimit(limits.maxObjectBytes),
    maxObjects: objectsLimit(limits.maxObjects),
    maxTotalBytes: bytesLimit(meter.left("bytes")),
    maxBaseBytes: BASE_BYTES,
  };
}

/** Lets Node's event loop turn: the first pass and each step run synchronously, so a push yields after each. */
const yielded = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A blob's bytes are never handed on: the store keeps only a blob's type. */
const NO_DATA = Buffer.alloc(0);

type Outcome<T> = { threw: false; value: T } | { threw: true; error: unknown };

function outcome<T>(call: () => T): Outcome<T> {
  try {
    return { threw: false, value: call() };
  } catch (error) {
    return { threw: true, error };
  }
}

/**
 * Reads a pushed pack through `binding`'s `PackIngest`, handing it the same `pack` at each step,
 * every resolved object to `sink` (a blob's `data` empty), asking `lookup` for thin-pack bases,
 * and charging `meter` after each call on the reader, failed or not. The reader is closed on
 * every path, so its index of the pack is freed when the read is over, not when V8 collects it.
 */
export function rustIngestPack(binding: Pick<Addon, "PackIngest">): IngestPack {
  return async (pack, lookup, sink, limits, meter) => {
    // The core's total is what the meter had left, so its refusal of the total is the meter's
    // running out and is reported in the meter's words while keeping the core's code.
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
    let failing = false;

    try {
      await yielded();

      // What of the reader's charges is accounted for: put on the meter, or, for a base given,
      // charged by `lookup` as it read it.
      let metered = 0;

      // Runs a call on the reader, then puts on the meter what the reader charged during it,
      // whether the call returned or threw. If the call threw, its error is the one thrown; if it
      // returned and `charged()` threw, that host failure is thrown so the read goes no further uncharged.
      const charged = <T>(call: () => T, given = false): T => {
        const result = outcome(() => readerCall(call));
        const now = outcome(() => readerCall(() => reader.charged()));

        if (!now.threw) {
          if (!given) meter.charge("bytes", now.value - metered);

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

          if (base) charged(() => reader.giveBase(base.type, base.data), true);
          else charged(() => reader.noBase());
        }
      }
    } catch (e) {
      failing = true;
      throw e;
    } finally {
      if (failing) closeAfterError(close);
      else close();
    }
  };
}

/** Reads a pushed pack and hands every resolved object to `sink`, within `limits` and `meter`. */
export const ingestPack: IngestPack = rustIngestPack(addon);
