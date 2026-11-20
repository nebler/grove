// The storage of the check before a ref moves (format/checked.ts decides it, through the
// switch): the push's own objects in memory, the lookups of stored objects and their bodies, the
// verdicts kept on special files, and taking what a move found whole out of quarantine.
//
// A verdict kept on a special file is the judgement of one mode's checks, and the two
// implementations differ on some special files (docs/development.md's table). So the store records
// in `meta` which mode's checks kept the verdicts (`verdictsBy`), and a check reads kept verdicts
// only through `storeOf`, which first reads that record: where it names another mode than the
// checks', or none (every store from before the record), the kept verdicts are deleted and the
// checks' mode written, in the push's transaction, so a push that fails leaves both as they were.
// The checks then judge each special file again as they meet it, and keep their own verdicts.
// Any change deletes, `both` to either side too: `both` keeps only what both judged alike, but in
// the Rust's words, which the TypeScript alone would not give, and one rule is simpler to hold.
//
// New objects wait in quarantine until a ref move checks them. An object out of quarantine was
// found whole by an earlier move, so the walk stops there, as git's stops at what the refs reach.
// Every body the check walks is charged to the request's meter.
import type { Db } from "./db.js";
import { type CheckStore, type Connectivity, Graph, type Want, tsCheckConnected } from "./format/checked.js";
import type { SpecialFile } from "./format/gitmodules.js";
import type { ObjectType } from "./format/objects.js";
import type { Mode } from "./format/switch.js";
import { READ_BATCH, chunks, marks } from "./sql.js";
import { inflate, setMeta } from "./storage.js";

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

/** The `meta` row that names the mode whose checks kept the verdicts in `special`. */
const VERDICTS_BY = "verdictsBy";

/**
 * Makes the verdicts in `special` `mode`'s: unless the store says they are already, deletes them
 * and says so. One read of `meta`; on a change, a delete and a write besides.
 */
async function verdictsOf(d: Db, mode: Mode) {
  if ((await d.meta(VERDICTS_BY)) === mode) return;

  await d.run("DELETE FROM special");
  await setMeta(d, VERDICTS_BY, mode);
}

/**
 * What a check under `mode` reads and keeps, through `d` (and its meter) and the push's own
 * objects `pushed`: the statements the TypeScript's check has always issued, in its order, for
 * both checks. The first read of kept verdicts first makes them `mode`'s (`verdictsOf`).
 */
export function storeOf(d: Db, pushed: PushedObjects | undefined, mode: Mode): CheckStore {
  return storeIn(d, pushed, mode, { settled: false }, true);
}

/** `storeOf`, whose aside shares with it `made`, whether the kept verdicts were made `mode`'s, and keeps nothing where `keeps` is false. */
function storeIn(d: Db, pushed: PushedObjects | undefined, mode: Mode, made: { settled: boolean }, keeps: boolean): CheckStore {
  return {
    pushed: (oid) => pushed?.get(oid),
    charge: (bytes) => d.meter.charge("bytes", bytes),
    lookUp: (oids) => d.lookUpForCheck(oids),
    async *bodies(items) {
      for await (const o of d.objects(items)) yield { oid: o.oid, type: o.type, data: inflate(o) };
    },
    async verdicts(oids) {
      if (oids.length === 0) return new Map();

      if (!made.settled) {
        await verdictsOf(d, mode);
        made.settled = true;
      }

      return d.verdicts(oids);
    },
    blob: async (oid) => (await d.object(oid))?.data ?? null,
    keep: async (oid: string, kind: SpecialFile, problem: string | null) => {
      if (keeps) await d.run("INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);
    },
    left: () => ({ bytes: d.meter.left("bytes"), items: d.meter.left("items"), reach: d.meter.left("reach") }),
    aside: () => storeIn(d.through((sql) => sql, d.meter.copy()), pushed, mode, made, false),
  };
}

/** The TypeScript's check of `roots` on `graph`, which holds what earlier moves of the same call met: for its vectors and its bounds' tests. */
export function checkConnected(d: Db, roots: Want[], pushed?: PushedObjects, graph = new Graph()): Promise<Connectivity> {
  return tsCheckConnected(storeOf(d, pushed, "ts"), roots, graph);
}

/** Takes objects a ref move found whole out of quarantine: from now on fetches and reads by id may name them. */
export async function publish(d: Db, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH)) await d.run(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
}
