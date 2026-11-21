import { PUSHED_BODY_BYTES, READ_BATCH_IDS } from "./limits.js";
import { type Tx, putParents } from "./db.js";
import type { SpecialFile } from "./format/addon.js";
import type { CheckStore, Want } from "./format/checked.js";
import type { ObjectType } from "./format/objects.js";
import { chunks, marks } from "./sql.js";
import { inflateWalkBody } from "./format/walk-wire.js";
import { setMeta } from "./storage.js";

export type { Want };


export class PushedObjects {
  readonly #objects = new Map<string, { type: ObjectType; data?: Buffer }>();
  readonly #retainedByteLimit: number;
  #retainedBytes = 0;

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
}

const VERDICTS_BY = "verdictsBy";
const RUST_VERDICTS = "rust";

async function ensureRustVerdicts(d: Tx) {
  if ((await d.meta(VERDICTS_BY)) === RUST_VERDICTS) return;

  await d.run("DELETE FROM special");
  await setMeta(d, VERDICTS_BY, RUST_VERDICTS);
}

export function storeOf(d: Tx, pushed?: PushedObjects): CheckStore {
  let settled = false;

  return {
    pushed: (oid) => pushed?.get(oid),
    charge: (bytes) => d.meter.charge("bytes", bytes),
    lookUp: (oids) => d.lookUpForCheck(oids),
    async *bodies(items) {
      for await (const o of d.objects(items)) yield { oid: o.oid, ...inflateWalkBody(o) };
    },
    async verdicts(oids) {
      if (oids.length === 0) return new Map();

      if (!settled) {
        await ensureRustVerdicts(d);
        settled = true;
      }

      return d.verdicts(oids);
    },
    blob: async (oid) => (await d.object(oid))?.data ?? null,
    keep: async (oid: string, kind: SpecialFile, problem: string | null) => {
      await d.run("INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);
    },
  };
}

export async function publish(d: Tx, oids: string[], parents: Iterable<[string, string][]>) {
  for (const rows of parents) await putParents(d, rows);

  for (const part of chunks(oids, READ_BATCH_IDS)) await d.run(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
}
