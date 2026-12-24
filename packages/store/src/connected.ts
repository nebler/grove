import { PACK_INDEX_ENTRY_BYTES, READ_BATCH_IDS } from "./limits.js";
import { Allowance, KeptMap } from "./kept.js";
import { type Tx } from "./db.js";
import type { SpecialFile } from "./format/addon.js";
import type { CheckStore, Want } from "./format/checked.js";
import type { ObjectType } from "./format/objects.js";
import { chunks } from "./sql.js";
import { META } from "./statements.js";
import { forgetClean, markGcNeeded, walkBody, setMeta } from "./storage.js";

export type { Want };

export class PushedObjects {
  readonly #types: KeptMap<string, ObjectType>;
  readonly #bodies: KeptMap<string, Buffer>;
  pack: number | undefined;

  constructor(maxObjects: number, retainedByteLimit: number) {
    this.#types = new KeptMap(new Allowance(maxObjects * PACK_INDEX_ENTRY_BYTES, `a push of over ${maxObjects} objects`), () => PACK_INDEX_ENTRY_BYTES);
    this.#bodies = new KeptMap(new Allowance(retainedByteLimit, `over ${retainedByteLimit} bytes of pushed bodies`), (_, data) => data.length);
  }

  add(oid: string, type: ObjectType, data: Buffer | undefined) {
    if (this.#types.has(oid)) return;

    this.#types.add(oid, type);

    if (type !== "blob" && data !== undefined) this.#bodies.tryAdd(oid, data);
  }

  get(oid: string): { type: ObjectType; data?: Buffer } | undefined {
    const type = this.#types.get(oid);
    const data = this.#bodies.get(oid);

    return type === undefined ? undefined : data === undefined ? { type } : { type, data };
  }

  handOver(oid: string): { type: ObjectType; data?: Buffer } | undefined {
    const held = this.get(oid);

    this.#bodies.evict(oid);

    return held;
  }

  has(oid: string): boolean {
    return this.#types.has(oid);
  }

  get size(): number {
    return this.#types.size;
  }
}

const RUST_VERDICTS = "rust";

async function ensureRustVerdicts(d: Tx) {
  if ((await d.meta(META.verdictsBy)) === RUST_VERDICTS) return;

  await d.sql.write("forgetVerdicts");
  await setMeta(d, META.verdictsBy, RUST_VERDICTS);
}

export function storeOf(d: Tx, pushed: PushedObjects | undefined, unpublished: Map<string, number>): CheckStore {
  let settled = false;

  return {
    pushed: (oid) => pushed?.handOver(oid),
    charge: (bytes) => d.meter.charge("bytes", bytes),
    async lookUp(oids) {
      const found = await d.lookUpForCheck(oids, pushed?.pack);

      for (const f of found) if (f.quarantined && f.unpublishedPack !== undefined) unpublished.set(f.oid, f.unpublishedPack);

      return found;
    },
    async *bodies(items) {
      for await (const o of d.bodies(items)) yield walkBody(o);
    },
    async verdicts(oids) {
      if (oids.length === 0) return new Map();

      if (!settled) {
        await ensureRustVerdicts(d);
        settled = true;
      }

      return d.verdicts(oids);
    },
    blob: async (oid) => (await d.objectForCheck(oid, pushed?.pack))?.data ?? null,
    keep: async (oid: string, kind: SpecialFile, problem: string | null) => {
      await d.sql.write("keepVerdict", oid, kind, problem);
    },
  };
}

export async function publish(d: Tx, oids: string[], parents: Iterable<[string, string][]>) {
  for (const rows of parents) await d.putParents(rows);

  if (oids.length > READ_BATCH_IDS && (await d.sql.fixed("hasQuarantine"))[0]?.present === 0) return;

  for (const part of chunks(oids, READ_BATCH_IDS)) await d.sql.write("publishIds", part);
}

export async function publishPacks(d: Tx, checked: ReadonlySet<string>, pushed: PushedObjects | undefined, unpublished: Map<string, number>): Promise<Set<number>> {
  const own = pushed?.pack;
  const packs = new Set<number>();
  let covered = 0;

  for (const oid of checked) {
    const held = unpublished.get(oid);

    if (held !== undefined) packs.add(held);

    if (own !== undefined && pushed?.has(oid)) covered++;
  }

  if (own !== undefined && covered > 0) packs.add(own);

  let json: string | undefined;

  for (const pack of packs) {
    if (pack === own && covered === pushed?.size) continue;

    json ??= JSON.stringify([...checked]);
    await d.sql.write("quarantineRestOfPack", pack, json);
  }

  for (const pack of packs) await d.sql.write("packLive", pack);

  if (own !== undefined && !packs.has(own)) await d.sql.write("packDead", own);

  return packs;
}

export async function dropCopies(d: Tx, packs: Iterable<number>) {
  for (const pack of [...packs].sort((a, b) => a - b)) {
    const [copies] = await d.sql.fixed("holdsCopies", pack);

    if (copies?.hidden) {
      await markGcNeeded(d);
      await forgetClean(d);
    }

    if (!copies?.published) continue;

    await d.sql.write("leanOnCopiesById", pack);
    await d.sql.write("dropCopies", pack);
    await d.sql.write("askGcIfMostlyDead", pack);
  }
}
