// Before a ref moves, the graph it will name must be whole and well formed: every object it
// reaches exists, has the type that names it, and passes git's strict checks (format/fsck.ts).
// New objects wait in quarantine until a ref move checks them; one out of quarantine is known
// whole, so the walk stops there, as git's stops at what the refs reach. Each blob a new tree
// names .gitmodules or .gitattributes is checked as that file, new or not, as git's fsck_finish
// does (one blob can have both names), at most once in its life: its verdict is kept.
import { fsckObject, specialFiles } from "./format/fsck.js";
import { type SpecialFile, specialFileProblem } from "./format/gitmodules.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseTag, rawEntries } from "./format/objects.js";
import { INFLATE_BYTES } from "./format/pack-index.js";
import { decompress } from "./format/zlib.js";
import { type Sized, readObjects, sizesOf } from "./reads.js";
import { READ_BATCH, type Sql, chunks, inBatches, marks } from "./sql.js";
import { getObject, objectSize } from "./storage.js";

export interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

export type Connectivity =
  /** `checked`: the quarantined objects found whole; `reached`: every object the walk reached, with its type. */
  | { ok: true; checked: string[]; reached: ReadonlyMap<string, ObjectType> }
  | { ok: false; reason: string };

/**
 * What one call that moves refs may read to check them. A push's walk can reach objects stored
 * before, which its pack's bounds don't cover: special files (a blob's verdict is kept once
 * parsed, in the `special` table, so it costs nothing again), and what earlier refused pushes left
 * in quarantine, read again by every walk that reaches it until gc.
 */
export interface Budget {
  /** Bytes of .gitmodules and .gitattributes not checked before. */
  special: number;
  /** Bytes of commits, trees and tags inflated: a pack's own bound (INFLATE_BYTES). */
  inflate: number;
}

export const SPECIAL_BYTES = 64 << 20;

/** A call's budget, shared by its moves. */
export const budget = (): Budget => ({ special: SPECIAL_BYTES, inflate: INFLATE_BYTES });

export interface Walk {
  /** What is left of the call's budget. */
  budget: Budget;
  /** Walk on through objects out of quarantine too: a copy's last step, which may have released part of its graph before a crash. */
  through?: boolean;
}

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
 * from before is used as it is; a blob not checked before is charged to the budget, then read,
 * and its verdict kept. One at a time: each is at most a file's limit.
 */
async function checkSpecial(d: Sql, special: Map<string, Set<SpecialFile>>, budget: Budget): Promise<string | null> {
  const kept = new Map<string, string | null>();

  await inBatches([...special.keys()], async (part) => {
    const rows = await d.execute<{ oid: string; kind: string; problem: string | null }>(
      `SELECT oid, kind, problem FROM special WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) kept.set(`${r.oid} ${r.kind}`, r.problem);
  });

  for (const [oid, kinds] of special) {
    let data: Buffer | null = null;

    for (const kind of kinds) {
      let problem = kept.get(`${oid} ${kind}`);

      if (problem === undefined) {
        if (data === null) {
          const size = (await objectSize(d, oid)) ?? 0;

          if (size > budget.special) return spent(".gitmodules and .gitattributes", size, budget.special);

          budget.special -= size;
          data = (await getObject(d, oid))?.data ?? Buffer.alloc(0);
        }

        problem = specialFileProblem(kind, data);
        await d.execute("INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);
      }

      if (problem !== null) return `blob ${oid}: ${problem}`;
    }
  }

  return null;
}

const spent = (what: string, size: number, left: number) => `the call's budget of ${what} to check is spent: ${size} bytes more, ${left} left`;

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

/**
 * Walks what `roots` reach through quarantined objects (all objects, `through`), breadth first,
 * a level READ_BATCH ids at a time: each object's size is charged to the budget before it is read,
 * and objects are read a run (RUN_BYTES) at a time. Ok with the quarantined objects it found whole
 * (for `release`), or the first missing, mistyped or malformed object, or a spent budget.
 */
export async function checkConnected(d: Sql, roots: Want[], walk: Walk): Promise<Connectivity> {
  const typeOf = new Map<string, ObjectType>();
  const checked: string[] = [];
  // Each special file's blob, with every name it has.
  const special = new Map<string, Set<SpecialFile>>();
  let level = new Level();

  for (const w of roots) {
    const problem = level.add(w);

    if (problem !== null) return { ok: false, reason: problem };
  }

  while (level.wants.size) {
    const next = new Level();

    for (const part of chunks([...level.wants], READ_BATCH)) {
      const sized = new Map((await sizesOf(d, part.map(([oid]) => oid), { bodies: walk.through ? "nonblob" : "quarantined", quarantine: true })).map((s) => [s.oid, s]));
      const toRead: Sized[] = [];

      for (const [oid, type] of part) {
        const s = sized.get(oid);

        if (!s) return { ok: false, reason: `missing ${type ?? "object"} ${oid}` };

        if (type !== null && s.type !== type) return { ok: false, reason: `${oid} is a ${s.type}, not a ${type}` };

        if (typeOf.has(oid)) continue;

        typeOf.set(oid, s.type);

        if (s.quarantined) checked.push(oid);

        if (s.type === "blob" || !(s.quarantined || walk.through)) continue;

        if (s.size > walk.budget.inflate) return { ok: false, reason: spent("commits, trees and tags", s.size, walk.budget.inflate) };

        walk.budget.inflate -= s.size;
        toRead.push(s);
      }

      for await (const o of readObjects(d, toRead)) {
        const data = decompress(o.z, o.size);
        const problem = fsckObject(o.type, data);

        if (problem !== null) return { ok: false, reason: `${o.type} ${o.oid}: ${problem}` };

        if (o.type === "tree") for (const f of specialFiles(data)) special.set(f.oid, (special.get(f.oid) ?? new Set()).add(f.kind));

        for (const n of named(o.type, data)) {
          const t = typeOf.get(n.oid);
          const why = t === undefined ? next.add(n) : n.type !== null && t !== n.type ? `${n.oid} is a ${t}, not a ${n.type}` : null;

          if (why !== null) return { ok: false, reason: why };
        }
      }
    }

    level = next;
  }

  const problem = await checkSpecial(d, special, walk.budget);

  return problem === null ? { ok: true, checked, reached: typeOf } : { ok: false, reason: problem };
}

/**
 * How many objects one transaction moves into or out of quarantine, at most, when there can be
 * many (a copy, gc): each row changes at most a page of the table and one of its index, so
 * 16 MiB, far under Rivet's 128 MiB of changed pages per transaction.
 */
export const MOVE_ROWS = 2000;

/** Takes objects a ref move found whole out of quarantine. */
export async function release(d: Sql, oids: string[]) {
  await inBatches(oids, async (part) => {
    await d.execute(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
  });
}

/** Puts stored objects back into quarantine: gc's first step before it deletes them. */
export async function quarantine(d: Sql, oids: string[]) {
  await inBatches(oids, async (part) => {
    await d.execute(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(part.length)})`, ...part);
  });
}
