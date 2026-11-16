// Reading the packs git pushes: deltas resolved, thin packs completed, every object handed on
// without holding the whole pack's objects in memory.
import { createHash } from "node:crypto";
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
export const HELD_BYTES = 256 << 20;

const NO_LIMITS: PackLimits = { maxObjects: Infinity, maxObjectBytes: Infinity };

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

function checkHeader(pack: Buffer, limits: PackLimits): number {
  if (pack.length < 32 || pack.subarray(0, 4).toString("ascii") !== "PACK") throw new Error("not a packfile");

  const count = pack.readUInt32BE(8);

  if (count > limits.maxObjects) throw new LimitError(`${count} objects in one push, over the limit of ${limits.maxObjects}`);

  const trailer = createHash("sha1").update(pack.subarray(0, pack.length - 20)).digest();

  if (!trailer.equals(pack.subarray(pack.length - 20))) throw new Error("pack checksum mismatch");

  return count;
}

/**
 * Reads a packfile and hands every object to `sink`: a first pass finds where each entry is; the
 * second resolves deltas in order and keeps a delta base only until its last delta is done.
 * Whole objects keep the pack's own compressed bytes. `lookup` finds bases outside the pack
 * (git sends "thin" packs). Memory is bounded by the limits and HELD_BYTES, whatever the pack says.
 */
export async function ingestPack(
  pack: Buffer,
  lookup: (oid: string) => Promise<Resolved | null>,
  sink: (o: StoredObject, delta: StoredDelta | undefined) => Promise<void>,
  limits: PackLimits = NO_LIMITS,
): Promise<number> {
  if (pack.length === 0) return 0;

  const count = checkHeader(pack, limits);
  const { entries, baseUses, baseOidUses } = indexPack(pack, count, limits);
  const total = { bytes: 0 };
  const byOffset = new HeldBases(baseUses, total);
  const byOid = new HeldBases(baseOidUses, total);
  const offsetOid = new Map<number, string>();

  const done = async (e: Entry, type: ObjectType, data: Buffer, z: Buffer) => {
    const oid = hashObject(type, data);

    offsetOid.set(e.offset, oid);

    const base = e.baseOffset === undefined ? e.baseOid : offsetOid.get(e.baseOffset);
    const delta = base !== undefined && base !== oid ? { base, size: e.size, z: Buffer.from(pack.subarray(e.start, e.end)) } : undefined;

    await sink({ oid, type, size: data.length, z }, delta);

    if (byOffset.needs(e.offset)) byOffset.hold(e.offset, { type, data });

    if (byOid.needs(oid)) byOid.hold(oid, { type, data });
  };

  const baseOf = async (e: Entry, outside: boolean): Promise<Resolved | null> => {
    if (e.baseOffset !== undefined) return byOffset.get(e.baseOffset) ?? null;

    if (e.baseOid === undefined) return null;

    return byOid.get(e.baseOid) ?? (outside ? await lookup(e.baseOid) : null);
  };

  const resolveDelta = async (e: Entry, base: Resolved) => {
    const data = applyDelta(base.data, decompress(pack.subarray(e.start, e.end), e.size));

    await done(e, base.type, data, Buffer.from(compress(data)));

    if (e.baseOffset !== undefined) byOffset.release(e.baseOffset);
    else if (e.baseOid !== undefined) byOid.release(e.baseOid);
  };

  let pending: Entry[] = [];

  // In pack order: an ofs-delta's base always comes earlier.
  for (const e of entries) {
    const type = NUM_TYPE.get(e.kind);

    if (type !== undefined) {
      const raw = pack.subarray(e.start, e.end);

      await done(e, type, decompress(raw, e.size), Buffer.from(raw));
      continue;
    }

    const base = await baseOf(e, true);

    if (base) await resolveDelta(e, base);
    else pending.push(e);
  }

  // Deltas whose base came later in the pack (rare): repeat until nothing is left.
  while (pending.length) {
    const next: Entry[] = [];

    for (const e of pending) {
      const base = await baseOf(e, false);

      if (base) await resolveDelta(e, base);
      else next.push(e);
    }

    if (next.length === pending.length) throw new Error(`unresolvable deltas: ${next.length}`);

    pending = next;
  }

  return count;
}
