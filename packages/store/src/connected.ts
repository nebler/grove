// Before a ref moves, the graph it will name must be whole and well formed: every object it
// reaches exists, has the type that names it, and passes git's strict checks (format/fsck.ts).
// New objects wait in quarantine until a ref move checks them; one out of quarantine is known
// whole, so the walk stops there, as git's stops at what the refs reach. Each blob a new tree
// names .gitmodules or .gitattributes is checked as that file, new or not, as git's fsck_finish
// does (one blob can have both names), at most once in its life: its verdict is kept.
import { fsckObject, specialFiles } from "./format/fsck.js";
import { type SpecialFile, specialFileProblem } from "./format/gitmodules.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseRawTree, parseTag } from "./format/objects.js";
import { INFLATE_BYTES } from "./format/pack-index.js";
import { decompress } from "./format/zlib.js";
import { type Sql, inBatches, marks } from "./sql.js";
import { getObject, objectSize } from "./storage.js";

export interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

export type Connectivity =
  /** `checked`: the quarantined objects found whole; `trusted`: the objects out of quarantine the walk reached. */
  | { ok: true; checked: string[]; trusted: Set<string> }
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

// `zh`: a commit's, tree's or tag's content to check (hex, as storage.ts reads BLOBs), to walk on.
type FoundRow = { oid: string; type: ObjectType; size: number; quarantined: number; zh: string | null };

/** What a well-formed commit, tree or tag names: the objects a clone needs beside it. */
function named(type: ObjectType, data: Buffer): Want[] {
  if (type === "commit") {
    const c = parseCommit(data);

    return [{ oid: c.tree, type: "tree" }, ...c.parents.map((p): Want => ({ oid: p, type: "commit" }))];
  }

  if (type === "tag") {
    const t = parseTag(data);

    return t ? [{ oid: t.object, type: t.type }] : [];
  }

  if (type !== "tree") return [];

  // A submodule names a commit of another repository.
  return parseRawTree(data).flatMap((e): Want[] => (e.mode === SUBMODULE_MODE ? [] : [{ oid: e.oid, type: e.mode === TREE_MODE ? "tree" : "blob" }]));
}

async function found(d: Sql, oids: string[], through: boolean): Promise<Map<string, FoundRow>> {
  const out = new Map<string, FoundRow>();

  await inBatches(oids, async (part) => {
    const rows = await d.execute<FoundRow>(
      `SELECT o.oid, o.type, o.size, q.oid IS NOT NULL AS quarantined, CASE WHEN (q.oid IS NOT NULL OR ?) AND o.type <> 'blob' THEN hex(o.z) END AS zh
       FROM objects o LEFT JOIN quarantine q ON q.oid = o.oid WHERE o.oid IN (${marks(part.length)})`, through ? 1 : 0, ...part);

    for (const r of rows) out.set(r.oid, r);
  });

  return out;
}

/**
 * Checks each special file's blob as each name it has, as git's fsck_finish does. A verdict kept
 * from before is used as it is; a blob not checked before is read, charged to the budget, and its
 * verdict kept. One at a time: each is at most a file's limit.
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

          if (size > budget.special) return `over ${SPECIAL_BYTES >> 20} MiB of .gitmodules and .gitattributes to check at once`;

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

/**
 * Walks what `roots` reach through quarantined objects (all objects, `through`), breadth first.
 * Ok with the quarantined objects it found whole (for `release`), or the first missing,
 * mistyped or malformed object. Linear in what it walks: each object is read and checked once.
 */
export async function checkConnected(d: Sql, roots: Want[], walk: Walk): Promise<Connectivity> {
  const through = walk.through ?? false;
  const typeOf = new Map<string, ObjectType>();
  const checked: string[] = [];
  const trusted = new Set<string>();
  // Each special file's blob, with every name it has.
  const special = new Map<string, Set<SpecialFile>>();
  let frontier: Want[] = roots;

  while (frontier.length) {
    const rows = await found(d, [...new Set(frontier.map((w) => w.oid))].filter((o) => !typeOf.has(o)), through);
    const next: Want[] = [];

    for (const w of frontier) {
      const t = typeOf.get(w.oid) ?? rows.get(w.oid)?.type;

      if (t === undefined) return { ok: false, reason: `missing ${w.type ?? "object"} ${w.oid}` };

      if (w.type !== null && t !== w.type) return { ok: false, reason: `${w.oid} is a ${t}, not a ${w.type}` };

      const row = rows.get(w.oid);

      if (typeOf.has(w.oid) || !row) continue;

      typeOf.set(w.oid, t);

      if (row.quarantined) checked.push(w.oid);
      else trusted.add(w.oid);

      if (row.zh === null) continue;

      if (row.size > walk.budget.inflate) return { ok: false, reason: `over ${INFLATE_BYTES >> 20} MiB of commits, trees and tags to check at once` };

      walk.budget.inflate -= row.size;

      const data = decompress(Buffer.from(row.zh, "hex"), row.size);
      const problem = fsckObject(t, data);

      if (problem !== null) return { ok: false, reason: `${t} ${w.oid}: ${problem}` };

      if (t === "tree") for (const f of specialFiles(data)) special.set(f.oid, (special.get(f.oid) ?? new Set()).add(f.kind));

      // A loop, not push(...): a tree's entries can outnumber what a call takes as arguments.
      for (const n of named(t, data)) next.push(n);
    }

    frontier = next;
  }

  const problem = await checkSpecial(d, special, walk.budget);

  return problem === null ? { ok: true, checked, trusted } : { ok: false, reason: problem };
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
