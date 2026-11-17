// Reading the packs git pushes: deltas resolved, thin packs completed, every object handed on
// without holding the whole pack's objects in memory.
import { createHash } from "node:crypto";
import type { Budget } from "../budget.js";
import { LimitError } from "../errors.js";
import { applyDelta } from "./delta.js";
import { type ObjectType, hashObject } from "./objects.js";
import { type StoredDelta, type StoredObject, NUM_TYPE } from "./pack.js";
import { type Entry, type PackLimits, indexPack } from "./pack-index.js";
import { compress, decompress } from "./zlib.js";

export type { PackLimits } from "./pack-index.js";

export interface Resolved {
  type: ObjectType;
  data: Buffer;
}

// Delta bases wait in memory until their last delta. A pack can make many large ones from few
// bytes (32 MiB of zeros compresses to 32 KiB), so what is held at once has its own bound.
const HELD_BYTES = 256 << 20;

/** The bases deltas still need, each until its last delta is done, within HELD_BYTES. */
class HeldBases<K> {
  readonly #uses: Map<K, number>;
  readonly #held = new Map<K, Resolved>();
  readonly #total: { bytes: number };

  constructor(uses: Map<K, number>, total: { bytes: number }) {
    this.#uses = uses;
    this.#total = total;
  }

  needs(key: K): boolean {
    return this.#uses.has(key);
  }

  get(key: K): Resolved | undefined {
    return this.#held.get(key);
  }

  hold(key: K, o: Resolved) {
    // An entry the pack holds twice is held once, and released once.
    if (this.#held.has(key)) return;

    this.#total.bytes += o.data.length;

    if (this.#total.bytes > HELD_BYTES) throw new LimitError(`the pack's delta bases need over ${HELD_BYTES >> 20} MiB held at once`);

    // zlib's sync calls return slices of a larger output buffer; a kept one is copied to its
    // exact size, or each small object would pin a whole chunk until it is freed.
    this.#held.set(key, { type: o.type, data: Buffer.from(o.data) });
  }

  /** One delta of `key` is done; the base goes once its last one is. */
  release(key: K) {
    const n = (this.#uses.get(key) ?? 1) - 1;

    if (n > 0) {
      this.#uses.set(key, n);

      return;
    }

    this.#uses.delete(key);
    this.#total.bytes -= this.#held.get(key)?.data.length ?? 0;
    this.#held.delete(key);
  }
}

function checkHeader(pack: Buffer, budget: Budget): number {
  if (pack.length < 32 || pack.subarray(0, 4).toString("ascii") !== "PACK") throw new Error("not a packfile");

  const count = pack.readUInt32BE(8);

  budget.charge("objects", count);

  const trailer = createHash("sha1").update(pack.subarray(0, pack.length - 20)).digest();

  if (!trailer.equals(pack.subarray(pack.length - 20))) throw new Error("pack checksum mismatch");

  return count;
}

/** Deltas waiting for a base not resolved yet, by that base's key (its offset, or its oid). */
class Waiting<K> {
  readonly #by = new Map<K, Entry[]>();

  add(key: K, e: Entry) {
    const list = this.#by.get(key);

    if (list) list.push(e);
    else this.#by.set(key, [e]);
  }

  /** The deltas waiting on `key`, which no longer wait. */
  take(key: K): Entry[] {
    const list = this.#by.get(key) ?? [];

    this.#by.delete(key);

    return list;
  }

  keys(): K[] {
    return [...this.#by.keys()];
  }

  has(key: K): boolean {
    return this.#by.has(key);
  }

  get size() {
    return this.#by.size;
  }
}

/** Finds a thin pack's base outside it, null if there is none; it charges `budget` for what it reads before reading it. */
export type Lookup = (oid: string, budget: Budget) => Promise<Resolved | null>;

/**
 * Reads a packfile and hands every object to `sink`: a first pass finds where each entry is; the
 * second resolves each object as soon as its base is, as git's index-pack does. A delta whose
 * base comes later waits, indexed by that base, and is resolved right after it (with all that
 * wait on it in turn, from an explicit stack), so every entry is resolved once: linear time,
 * whatever order the pack has. A delta base is held only until its last delta is done. Whole
 * objects keep the pack's own compressed bytes. A ref-delta whose base the pack never made has
 * its base outside it (git sends "thin" packs): `lookup` finds each such base once, after the
 * pass, charged to the budget before it is read. Memory is bounded by the limits and HELD_BYTES,
 * whatever the pack says.
 */
export async function ingestPack(
  pack: Buffer,
  lookup: Lookup,
  sink: (o: StoredObject, delta: StoredDelta | undefined) => Promise<void>,
  limits: PackLimits,
  budget: Budget,
): Promise<number> {
  if (pack.length === 0) return 0;

  const count = checkHeader(pack, budget);
  const { entries, baseUses, baseOidUses } = indexPack(pack, count, limits, budget);
  const total = { bytes: 0 };
  const byOffset = new HeldBases(baseUses, total);
  const byOid = new HeldBases(baseOidUses, total);
  const offsetOid = new Map<number, string>();
  const waitingOffset = new Waiting<number>();
  const waitingOid = new Waiting<string>();

  /** Stores an object and holds it if deltas will need it; returns its oid. */
  const done = async (e: Entry, type: ObjectType, data: Buffer, z: Buffer): Promise<string> => {
    const oid = hashObject(type, data);

    offsetOid.set(e.offset, oid);

    const base = e.baseOffset === undefined ? e.baseOid : offsetOid.get(e.baseOffset);
    const delta = base !== undefined && base !== oid ? { base, size: e.size, z: Buffer.from(pack.subarray(e.start, e.end)) } : undefined;

    await sink({ oid, type, size: data.length, z }, delta);

    if (byOffset.needs(e.offset)) byOffset.hold(e.offset, { type, data });

    if (byOid.needs(oid)) byOid.hold(oid, { type, data });

    return oid;
  };

  /** Resolves `first` (with its base, for a delta), then every delta waiting on what it made. */
  const settle = async (first: Entry, firstBase: Resolved | null) => {
    const stack: [Entry, Resolved | null][] = [[first, firstBase]];

    for (let item = stack.pop(); item; item = stack.pop()) {
      const [e, base] = item;
      const raw = pack.subarray(e.start, e.end);
      const type = NUM_TYPE.get(e.kind);
      let oid: string;

      if (type !== undefined) {
        oid = await done(e, type, decompress(raw, e.size), Buffer.from(raw));
      } else if (base === null) {
        throw new Error(`delta at ${e.offset} lost its base`);
      } else {
        const data = applyDelta(base.data, decompress(raw, e.size));

        oid = await done(e, base.type, data, Buffer.from(compress(data)));

        if (e.baseOffset !== undefined) byOffset.release(e.baseOffset);
        else if (e.baseOid !== undefined) byOid.release(e.baseOid);
      }

      for (const child of waitingOffset.take(e.offset)) stack.push([child, byOffset.get(e.offset) ?? null]);

      for (const child of waitingOid.take(oid)) stack.push([child, byOid.get(oid) ?? null]);
    }
  };

  for (const e of entries) {
    if (NUM_TYPE.has(e.kind)) await settle(e, null);
    else if (e.baseOffset !== undefined) {
      const base = byOffset.get(e.baseOffset);

      if (base) await settle(e, base);
      else waitingOffset.add(e.baseOffset, e);
    } else if (e.baseOid !== undefined) {
      const base = byOid.get(e.baseOid);

      if (base) await settle(e, base);
      else waitingOid.add(e.baseOid, e);
    }
  }

  for (const oid of waitingOid.keys()) {
    // Resolving an earlier one may have resolved this one's base inside the pack.
    const base = waitingOid.has(oid) ? await lookup(oid, budget) : null;

    if (base) for (const e of waitingOid.take(oid)) await settle(e, base);
  }

  if (waitingOffset.size || waitingOid.size) throw new Error(`unresolvable deltas: bases of ${waitingOffset.size + waitingOid.size} never resolved`);

  return count;
}
