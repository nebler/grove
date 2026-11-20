// The storage of the check before a ref moves (format/checked.ts decides it, through the
// switch): the push's own objects in memory, the lookups of stored objects and their bodies, the
// verdicts kept on special files, and taking what a move found whole out of quarantine.
//
// New objects wait in quarantine until a ref move checks them. An object out of quarantine was
// found whole by an earlier move, so the walk stops there, as git's stops at what the refs reach.
// Every body the check walks is charged to the request's meter.
import type { Db } from "./db.js";
import { type CheckStore, type Connectivity, Graph, type Want, tsCheckConnected } from "./format/checked.js";
import type { SpecialFile } from "./format/gitmodules.js";
import type { ObjectType } from "./format/objects.js";
import { READ_BATCH, chunks, marks } from "./sql.js";
import { inflate } from "./storage.js";

export { type Connectivity, Graph, type Want };

// The most a push keeps in memory of its own commits', trees' and tags' bodies for its check.
// expressjs/express's are about 15 MiB.
const PUSHED_BODY_BYTES = 64 << 20;

/**
 * A push's own objects, as its pack was read: each one's type, and the body of each commit, tree
 * and tag while they fit PUSHED_BODY_BYTES. Each was hashed as it was read, so its id is its
 * content, and stored before any ref moves. The check walks these in memory instead of reading
 * them back. No gc runs while the push holds its share of the lock, so each is still stored when
 * its ref moves.
 */
export class PushedObjects {
  readonly #objects = new Map<string, { type: ObjectType; data?: Buffer }>();
  readonly #most: number;
  #bytes = 0;

  constructor(most = PUSHED_BODY_BYTES) {
    this.#most = most;
  }

  add(oid: string, type: ObjectType, data: Buffer) {
    const keep = type !== "blob" && this.#bytes + data.length <= this.#most;

    if (keep) this.#bytes += data.length;

    // A slice of zlib's output would pin the whole buffer: copied to its size.
    this.#objects.set(oid, keep ? { type, data: Buffer.from(data) } : { type });
  }

  get(oid: string): { type: ObjectType; data?: Buffer } | undefined {
    return this.#objects.get(oid);
  }
}

/**
 * What a check reads and keeps, through `d` (and its meter) and the push's own objects `pushed`:
 * the statements the TypeScript's check has always issued, in its order, for both checks.
 */
export function storeOf(d: Db, pushed: PushedObjects | undefined, keeps = true): CheckStore {
  return {
    pushed: (oid) => pushed?.get(oid),
    charge: (bytes) => d.meter.charge("bytes", bytes),
    lookUp: (oids) => d.lookUpForCheck(oids),
    async *bodies(items) {
      for await (const o of d.objects(items)) yield { oid: o.oid, type: o.type, data: inflate(o) };
    },
    verdicts: (oids) => d.verdicts(oids),
    blob: async (oid) => (await d.object(oid))?.data ?? null,
    keep: async (oid: string, kind: SpecialFile, problem: string | null) => {
      if (keeps) await d.run("INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);
    },
    left: () => ({ bytes: d.meter.left("bytes"), items: d.meter.left("items"), reach: d.meter.left("reach") }),
    aside: () => storeOf(d.through((sql) => sql, d.meter.copy()), pushed, false),
  };
}

/** The TypeScript's check of `roots` on `graph`, which holds what earlier moves of the same call met: for its vectors and its bounds' tests. */
export function checkConnected(d: Db, roots: Want[], pushed?: PushedObjects, graph = new Graph()): Promise<Connectivity> {
  return tsCheckConnected(storeOf(d, pushed), roots, graph);
}

/** Takes objects a ref move found whole out of quarantine: from now on fetches and reads by id may name them. */
export async function publish(d: Db, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH)) await d.run(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
}
