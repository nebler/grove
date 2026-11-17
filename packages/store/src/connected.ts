// Before a ref moves, the graph it will name must be whole and well formed: every object it
// reaches exists, has the type that names it, and passes git's strict checks (format/fsck.ts).
// New objects wait in quarantine until a ref move checks them; one out of quarantine is known
// whole, so the walk stops there, as git's stops at what the refs reach. Each blob a new tree
// names .gitmodules or .gitattributes is checked as that file, new or not, as git's fsck_finish
// does (one blob can have both names), at most once in its life: its verdict is kept.
import type { Db, Sized } from "./db.js";
import { LimitError } from "./errors.js";
import { fsckObject, specialFiles } from "./format/fsck.js";
import { type SpecialFile, specialFileProblem } from "./format/gitmodules.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseTag, rawEntries } from "./format/objects.js";
import { READ_BATCH, chunks, inBatches, marks } from "./sql.js";
import { inflate } from "./storage.js";

export interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

export type Connectivity =
  /** `checked`: the quarantined objects found whole; `reached`: every object the walk reached, with its type. */
  | { ok: true; checked: string[]; reached: ReadonlyMap<string, ObjectType> }
  | { ok: false; reason: string };

/** What a well-formed commit, tree or tag names: the objects a clone needs beside it. */
function* named(type: ObjectType, data: Buffer): Generator<Want> {
  if (type === "commit") {
    const c = parseCommit(data);

    yield { oid: c.tree, type: "tree" };

    for (const p of c.parents) yield { oid: p, type: "commit" };
  } else if (type === "tag") {
    const t = parseTag(data);

    if (t) yield { oid: t.object, type: t.type };
  } else if (type === "tree") {
    // A submodule names a commit of another repository.
    for (const e of rawEntries(data)) if (e.mode !== SUBMODULE_MODE) yield { oid: e.oid, type: e.mode === TREE_MODE ? "tree" : "blob" };
  }
}

/**
 * Checks each special file's blob as each name it has, as git's fsck_finish does. A verdict kept
 * from before is used as it is; a blob not checked before is read (charged), and its verdict
 * kept. One at a time: each is at most a file's limit.
 */
async function checkSpecial(d: Db, special: Map<string, Set<SpecialFile>>): Promise<string | null> {
  const kept = await d.verdicts([...special.keys()]);

  for (const [oid, kinds] of special) {
    let data: Buffer | null = null;

    for (const kind of kinds) {
      let problem = kept.get(`${oid} ${kind}`);

      if (problem === undefined) {
        data ??= (await d.object(oid))?.data ?? Buffer.alloc(0);
        problem = specialFileProblem(kind, data);
        await d.run("INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);
      }

      if (problem !== null) return `blob ${oid}: ${problem}`;
    }
  }

  return null;
}

/** Each object a level of the walk names once, with the type its names say, or why two names disagree. */
class Level {
  readonly wants = new Map<string, ObjectType | null>();

  add(w: Want): string | null {
    const had = this.wants.get(w.oid);

    if (had && w.type && had !== w.type) return `${w.oid} is named a ${had} and a ${w.type}`;

    if (!had) this.wants.set(w.oid, w.type);

    return null;
  }
}

// What a push holds of its own commits', trees' and tags' bodies for its check, at most: express's
// are about 15 MiB.
const HELD_BYTES = 64 << 20;

/**
 * A push's own objects, as its pack was read (each hashed, so its id is its content), and stored
 * before any ref moves: each one's type, and the body of each commit, tree and tag within
 * HELD_BYTES (`most`). The check walks them here instead of reading them back. No gc runs while the push
 * holds its share of the lock, so each is still stored when its ref moves.
 */
export class Held {
  readonly #objects = new Map<string, { type: ObjectType; data?: Buffer }>();
  // Found whole by a ref move of this push: a later move's walk stops there, as at an object out of quarantine.
  readonly #released = new Set<string>();
  readonly #most: number;
  #bytes = 0;

  constructor(most = HELD_BYTES) {
    this.#most = most;
  }

  add(oid: string, type: ObjectType, data: Buffer) {
    const keep = type !== "blob" && this.#bytes + data.length <= this.#most;

    if (keep) this.#bytes += data.length;

    // A slice of zlib's output buffer would pin all of it: copied to its size.
    this.#objects.set(oid, keep ? { type, data: Buffer.from(data) } : { type });
  }

  get(oid: string): { type: ObjectType; data?: Buffer; released: boolean } | undefined {
    const o = this.#objects.get(oid);

    return o && { ...o, released: this.#released.has(oid) };
  }

  release(oids: string[]) {
    for (const oid of oids) this.#released.add(oid);
  }
}

/**
 * Walks what `roots` reach through quarantined objects, breadth first: through the push's own
 * objects (`held`) in memory as far as they go, the rest a level READ_BATCH ids at a time, a run
 * (RUN_BYTES) a query. Ok with the objects it found whole (for `release`), or the first missing,
 * mistyped or malformed object, or a spent meter.
 */
export async function checkConnected(d: Db, roots: Want[], held?: Held): Promise<Connectivity> {
  try {
    return await walkGraph(d, roots, held);
  } catch (e) {
    if (e instanceof LimitError) return { ok: false, reason: e.message };

    throw e;
  }
}

async function walkGraph(d: Db, roots: Want[], held: Held | undefined): Promise<Connectivity> {
  const typeOf = new Map<string, ObjectType>();
  const checked: string[] = [];
  // Each special file's blob, with every name it has.
  const special = new Map<string, Set<SpecialFile>>();
  let level = new Level();

  /** Checks a commit, tree or tag; each name it has that the walk hasn't met goes to `meet`. */
  const visit = (oid: string, type: ObjectType, data: Buffer, meet: (w: Want) => string | null): string | null => {
    const problem = fsckObject(type, data);

    if (problem !== null) return `${type} ${oid}: ${problem}`;

    if (type === "tree") for (const f of specialFiles(data)) special.set(f.oid, (special.get(f.oid) ?? new Set()).add(f.kind));

    for (const n of named(type, data)) {
      const t = typeOf.get(n.oid);
      const why = t === undefined ? meet(n) : n.type !== null && t !== n.type ? `${n.oid} is a ${t}, not a ${n.type}` : null;

      if (why !== null) return why;
    }

    return null;
  };

  for (const w of roots) {
    const problem = level.add(w);

    if (problem !== null) return { ok: false, reason: problem };
  }

  while (level.wants.size) {
    const next = new Level();
    // The push's own objects first, as far as they go: only what they name outside them waits for a query.
    const stack: Want[] = [...level.wants].map(([oid, type]) => ({ oid, type }));
    const stored = new Level();

    for (let w = stack.pop(); w !== undefined; w = stack.pop()) {
      const t = typeOf.get(w.oid);
      const h = held?.get(w.oid);

      if (t !== undefined) {
        if (w.type !== null && t !== w.type) return { ok: false, reason: `${w.oid} is a ${t}, not a ${w.type}` };
      } else if (!h || (h.type !== "blob" && !h.data && !h.released)) {
        const why = stored.add(w);

        if (why !== null) return { ok: false, reason: why };
      } else if (w.type !== null && h.type !== w.type) {
        return { ok: false, reason: `${w.oid} is a ${h.type}, not a ${w.type}` };
      } else {
        typeOf.set(w.oid, h.type);

        if (h.released) continue;

        checked.push(w.oid);

        const why = h.data ? visit(w.oid, h.type, h.data, (n) => {
          stack.push(n);

          return null;
        }) : null;

        if (why !== null) return { ok: false, reason: why };
      }
    }

    for (const part of chunks([...stored.wants], READ_BATCH)) {
      const sized = new Map((await d.sizes(part.map(([oid]) => oid), { bodies: "quarantined", quarantine: true })).map((s) => [s.oid, s]));
      const toRead: Sized[] = [];

      for (const [oid, type] of part) {
        const s = sized.get(oid);

        if (!s) return { ok: false, reason: `missing ${type ?? "object"} ${oid}` };

        if (type !== null && s.type !== type) return { ok: false, reason: `${oid} is a ${s.type}, not a ${type}` };

        if (typeOf.has(oid)) continue;

        typeOf.set(oid, s.type);

        if (s.quarantined) checked.push(oid);

        if (s.type !== "blob" && s.quarantined) toRead.push(s);
      }

      for await (const o of d.objects(toRead)) {
        const why = visit(o.oid, o.type, inflate(o), (n) => next.add(n));

        if (why !== null) return { ok: false, reason: why };
      }
    }

    level = next;
  }

  const problem = await checkSpecial(d, special);

  return problem === null ? { ok: true, checked, reached: typeOf } : { ok: false, reason: problem };
}

/**
 * How many objects one transaction moves into or out of quarantine, at most, when there can be
 * many (gc): each row changes at most a page of the table and one of its index, so
 * 16 MiB, far under Rivet's 128 MiB of changed pages per transaction.
 */
export const MOVE_ROWS = 2000;

/** Takes objects a ref move found whole out of quarantine. */
export async function release(d: Db, oids: string[]) {
  await inBatches(oids, async (part) => {
    await d.run(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
  });
}

/** Puts stored objects back into quarantine: gc's first step before it deletes them. */
export async function quarantine(d: Db, oids: string[]) {
  await inBatches(oids, async (part) => {
    await d.run(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(part.length)})`, ...part);
  });
}
