// The storage of the check before a ref moves (format/checked.ts decides it): the push's own
// objects in memory, the lookups of stored objects and their bodies, the verdicts kept on special
// files, and taking what a move found whole out of quarantine.
//
// Older versions of grove wrote verdicts from a TypeScript format layer into `special`, or wrote
// verdicts before `verdictsBy` existed, and the Rust checks judge some special files differently
// (for instance a `.gitmodules` containing 0xff). So `storeOf` checks `meta.verdictsBy === "rust"`
// before reading `special`; if it is absent or anything else, it deletes the old verdicts and
// records `"rust"` in the push's transaction, so a failed push leaves both as they were.
//
// New objects wait in quarantine until a ref move checks them. An object out of quarantine was
// found whole by an earlier move, so the walk stops there, as git's stops at what the refs reach.
// Every body the check walks is charged to the request's meter.
import { PUSHED_BODY_BYTES, READ_BATCH_IDS } from "./limits.js";
import { type Tx, putParents } from "./db.js";
import type { SpecialFile } from "./format/addon.js";
import type { CheckStore, Want } from "./format/checked.js";
import type { ObjectType } from "./format/objects.js";
import { chunks, marks } from "./sql.js";
import { inflate, setMeta } from "./storage.js";

export type { Want };

// The most a push keeps in memory of its own commits', trees' and tags' bodies for its check.
// expressjs/express's are about 15 MiB.

/**
 * A push's own objects, as its pack was read: each one's type, and the body of each commit, tree
 * and tag while they fit PUSHED_BODY_BYTES. Each was hashed as it was read, so its id is its
 * content, and stored before any ref moves. The check walks these in memory instead of reading
 * them back. No gc runs while the push holds its share of the lock, so each is still stored when
 * its ref moves.
 */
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

/** The `meta` row recording that `special` holds verdicts written by the Rust checks. */
const VERDICTS_BY = "verdictsBy";
const RUST_VERDICTS = "rust";

/**
 * Ensures `special` holds Rust verdicts: unless `meta.verdictsBy` is already `"rust"`, clears
 * stale verdicts from older versions and records `"rust"` in this transaction.
 */
async function ensureRustVerdicts(d: Tx) {
  if ((await d.meta(VERDICTS_BY)) === RUST_VERDICTS) return;

  await d.run("DELETE FROM special");
  await setMeta(d, VERDICTS_BY, RUST_VERDICTS);
}

/** What a check reads and keeps, through `d` (and its meter) and the push's own objects `pushed`. */
export function storeOf(d: Tx, pushed?: PushedObjects): CheckStore {
  let settled = false;

  return {
    pushed: (oid) => pushed?.get(oid),
    charge: (bytes) => d.meter.charge("bytes", bytes),
    lookUp: (oids) => d.lookUpForCheck(oids),
    async *bodies(items) {
      for await (const o of d.objects(items)) yield { oid: o.oid, type: o.type, data: inflate(o) };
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

/** Takes objects a ref move found whole out of quarantine: from now on fetches and reads by id may name them. */
export async function publish(d: Tx, oids: string[], parents: Iterable<[string, string][]>) {
  for (const rows of parents) await putParents(d, rows);

  for (const part of chunks(oids, READ_BATCH_IDS)) await d.run(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
}
