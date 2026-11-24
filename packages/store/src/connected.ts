import { PUSHED_BODY_BYTES, READ_BATCH_IDS } from "./limits.js";
import { type Tx } from "./db.js";
import type { SpecialFile } from "./format/addon.js";
import type { CheckStore, Want } from "./format/checked.js";
import type { ObjectType } from "./format/objects.js";
import { chunks, marks } from "./sql.js";
import { walkBody, setMeta } from "./storage.js";

export type { Want };

export class PushedObjects {
  readonly #objects = new Map<string, { type: ObjectType; data?: Buffer }>();
  readonly #retainedByteLimit: number;
  #retainedBytes = 0;
  pack: number | undefined;

  constructor(retainedByteLimit = PUSHED_BODY_BYTES) {
    this.#retainedByteLimit = retainedByteLimit;
  }

  add(oid: string, type: ObjectType, data: Buffer) {
    if (this.#objects.has(oid)) return;

    const keep = type !== "blob" && this.#retainedBytes + data.length <= this.#retainedByteLimit;

    if (keep) this.#retainedBytes += data.length;

    this.#objects.set(oid, keep ? { type, data } : { type });
  }

  get(oid: string): { type: ObjectType; data?: Buffer } | undefined {
    return this.#objects.get(oid);
  }

  has(oid: string): boolean {
    return this.#objects.has(oid);
  }
}

const VERDICTS_BY = "verdictsBy";
const RUST_VERDICTS = "rust";

async function ensureRustVerdicts(d: Tx) {
  if ((await d.meta(VERDICTS_BY)) === RUST_VERDICTS) return;

  await d.sql.writeText("DELETE FROM special");
  await setMeta(d, VERDICTS_BY, RUST_VERDICTS);
}

export function storeOf(d: Tx, pushed: PushedObjects | undefined, unpublished: Map<string, number>): CheckStore {
  let settled = false;

  return {
    pushed: (oid) => pushed?.get(oid),
    charge: (bytes) => d.meter.charge("bytes", bytes),
    async lookUp(oids) {
      const found = await d.lookUpForCheck(oids, pushed?.pack);

      for (const f of found) if (f.unpublishedPack !== undefined) unpublished.set(f.oid, f.unpublishedPack);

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
      await d.sql.writeText("INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);
    },
  };
}

export async function publish(d: Tx, oids: string[], parents: Iterable<[string, string][]>) {
  for (const rows of parents) await d.putParents(rows);

  for (const part of chunks(oids, READ_BATCH_IDS)) await d.sql.writeText(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
}

export async function publishPacks(d: Tx, checked: string[], pushed: PushedObjects | undefined, unpublished: Map<string, number>): Promise<Set<number>> {
  const own = pushed?.pack;
  const packs = new Set<number>();

  for (const oid of checked) {
    const held = unpublished.get(oid);

    if (held !== undefined) packs.add(held);

    if (own !== undefined && pushed?.has(oid)) packs.add(own);
  }

  const json = packs.size ? JSON.stringify(checked) : "[]";

  for (const pack of packs) {
    await d.sql.writeText(`INSERT OR IGNORE INTO quarantine (oid) SELECT lower(hex(l.oid)) FROM located l WHERE l.pack = ?
      AND l.oid NOT IN (SELECT unhex(value) FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = lower(hex(l.oid)))
      AND NOT EXISTS (SELECT 1 FROM located v JOIN packs p ON p.id = v.pack AND p.state = 'live' WHERE v.oid = l.oid)`, pack, json);
  }

  for (const pack of packs) await d.sql.writeText("UPDATE packs SET state = 'live' WHERE id = ?", pack);

  if (own !== undefined && !packs.has(own)) await d.sql.writeText("UPDATE packs SET state = 'dead' WHERE id = ?", own);

  return packs;
}
