// The check before a ref moves: the graph it will name must be whole and well formed. Every
// object it reaches exists, has the type whatever names it says, and passes git's strict checks
// (format/fsck.ts).
//
// New objects wait in quarantine until a ref move checks them. An object out of quarantine was
// found whole by an earlier move, so the walk stops there, as git's stops at what the refs reach.
// A blob a new tree names .gitmodules or .gitattributes is checked as that file, new or not, as
// git's fsck_finish does (one blob can have both names), and its verdict is kept, so each blob is
// parsed as each kind once in its life.
import type { Db, Sized } from "./db.js";
import { LimitError } from "./errors.js";
import { fsckObject, specialFiles } from "./format/fsck.js";
import { type SpecialFile, specialFileProblem } from "./format/gitmodules.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseTag, rawEntries } from "./format/objects.js";
import { READ_BATCH, chunks, marks } from "./sql.js";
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

/** The objects a well-formed commit, tree or tag names: what a clone needs beside it. */
function* namesIn(type: ObjectType, data: Buffer): Generator<Want> {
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
 * Checks each special file's blob as each name it has. A kept verdict is used as it is; a blob
 * not checked before is read (charged) and its verdict kept. One blob at a time: each is at most
 * a file's limit.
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

/** The objects one level of the walk will look at, each once with the type its names say; a conflict if two names disagree. */
class Level {
  readonly wants = new Map<string, ObjectType | null>();

  add(w: Want): string | null {
    const had = this.wants.get(w.oid);

    if (had && w.type && had !== w.type) return `${w.oid} is named a ${had} and a ${w.type}`;

    if (!had) this.wants.set(w.oid, w.type);

    return null;
  }
}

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
  // Found whole by an earlier ref move of this push: a later move's walk stops there, as at an object out of quarantine.
  readonly #checked = new Set<string>();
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

  get(oid: string): { type: ObjectType; data?: Buffer; checked: boolean } | undefined {
    const o = this.#objects.get(oid);

    return o && { ...o, checked: this.#checked.has(oid) };
  }

  markChecked(oids: string[]) {
    for (const oid of oids) this.#checked.add(oid);
  }
}

/**
 * Walks what `roots` reach through quarantined objects, breadth first: through the push's own
 * objects (`pushed`) in memory as far as they go, the rest read a level at a time. Ok with the
 * objects it found whole (to `publish`), or the first missing, mistyped or malformed object, or a
 * spent meter.
 */
export async function checkConnected(d: Db, roots: Want[], pushed?: PushedObjects): Promise<Connectivity> {
  try {
    return await walkGraph(d, roots, pushed);
  } catch (e) {
    if (e instanceof LimitError) return { ok: false, reason: e.message };

    throw e;
  }
}

async function walkGraph(d: Db, roots: Want[], pushed: PushedObjects | undefined): Promise<Connectivity> {
  const typeOf = new Map<string, ObjectType>();
  const checked: string[] = [];
  // Each special file's blob, with every name it has.
  const special = new Map<string, Set<SpecialFile>>();
  let level = new Level();

  /** Checks a commit, tree or tag; each object it names that the walk hasn't met goes to `meet`. */
  const visit = (oid: string, type: ObjectType, data: Buffer, meet: (w: Want) => string | null): string | null => {
    const problem = fsckObject(type, data);

    if (problem !== null) return `${type} ${oid}: ${problem}`;

    if (type === "tree") for (const f of specialFiles(data)) special.set(f.oid, (special.get(f.oid) ?? new Set()).add(f.kind));

    for (const n of namesIn(type, data)) {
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
    // The push's own objects first, as deep as they go in memory; what they name outside them
    // waits for this level's queries.
    const stack: Want[] = [...level.wants].map(([oid, type]) => ({ oid, type }));
    const toRead = new Level();

    for (let w = stack.pop(); w !== undefined; w = stack.pop()) {
      const t = typeOf.get(w.oid);
      const p = pushed?.get(w.oid);

      if (t !== undefined) {
        if (w.type !== null && t !== w.type) return { ok: false, reason: `${w.oid} is a ${t}, not a ${w.type}` };
      } else if (!p || (p.type !== "blob" && !p.data && !p.checked)) {
        // Not pushed, or pushed but its body didn't fit in memory: read it back.
        const why = toRead.add(w);

        if (why !== null) return { ok: false, reason: why };
      } else if (w.type !== null && p.type !== w.type) {
        return { ok: false, reason: `${w.oid} is a ${p.type}, not a ${w.type}` };
      } else {
        typeOf.set(w.oid, p.type);

        if (p.checked) continue;

        checked.push(w.oid);

        const why = p.data ? visit(w.oid, p.type, p.data, (n) => {
          stack.push(n);

          return null;
        }) : null;

        if (why !== null) return { ok: false, reason: why };
      }
    }

    for (const part of chunks([...toRead.wants], READ_BATCH)) {
      const found = new Map((await d.lookUpForCheck(part.map(([oid]) => oid))).map((s) => [s.oid, s]));
      const bodies: Sized[] = [];

      for (const [oid, type] of part) {
        const s = found.get(oid);

        if (!s) return { ok: false, reason: `missing ${type ?? "object"} ${oid}` };

        if (type !== null && s.type !== type) return { ok: false, reason: `${oid} is a ${s.type}, not a ${type}` };

        if (typeOf.has(oid)) continue;

        typeOf.set(oid, s.type);

        if (s.quarantined) checked.push(oid);

        if (s.type !== "blob" && s.quarantined) bodies.push(s);
      }

      for await (const o of d.objects(bodies)) {
        const why = visit(o.oid, o.type, inflate(o), (n) => next.add(n));

        if (why !== null) return { ok: false, reason: why };
      }
    }

    level = next;
  }

  const problem = await checkSpecial(d, special);

  return problem === null ? { ok: true, checked, reached: typeOf } : { ok: false, reason: problem };
}

/** Takes objects a ref move found whole out of quarantine: from now on fetches and reads by id may name them. */
export async function publish(d: Db, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH)) await d.run(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
}
