// Before a ref moves, the graph it will name must be whole and well formed: every object it
// reaches exists, has the type that names it, and passes git's strict checks (format/fsck.ts).
// New objects wait in quarantine until a ref move checks them; one out of quarantine is known
// whole, so the walk stops there, as git's stops at what the refs reach. Each blob a new tree
// names .gitmodules or .gitattributes is checked as that file, new or not, as git's fsck_finish
// does: one blob can have both names.
import { fsckObject, specialFiles } from "./format/fsck.js";
import { type SpecialFile, specialFileProblem } from "./format/gitmodules.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseRawTree, parseTag } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import { type Sql, inBatches, marks } from "./sql.js";
import { getObject } from "./storage.js";

interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

export type Connectivity =
  /** `checked`: the quarantined objects found whole; `trusted`: the objects out of quarantine the walk reached. */
  | { ok: true; checked: string[]; trusted: Set<string> }
  | { ok: false; reason: string };

// `zh`: a quarantined commit's, tree's or tag's content (hex, as storage.ts reads BLOBs), to walk on.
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

async function found(d: Sql, oids: string[]): Promise<Map<string, FoundRow>> {
  const out = new Map<string, FoundRow>();

  await inBatches(oids, async (part) => {
    const rows = await d.execute<FoundRow>(
      `SELECT o.oid, o.type, o.size, q.oid IS NOT NULL AS quarantined, CASE WHEN q.oid IS NOT NULL AND o.type <> 'blob' THEN hex(o.z) END AS zh
       FROM objects o LEFT JOIN quarantine q ON q.oid = o.oid WHERE o.oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, r);
  });

  return out;
}

/**
 * Walks what `tip` reaches through quarantined objects. Ok with the quarantined objects it
 * found whole (for `release`), or the first missing, mistyped or malformed object.
 */
export async function checkConnected(d: Sql, tip: string, type: ObjectType | null): Promise<Connectivity> {
  const typeOf = new Map<string, ObjectType>();
  const checked: string[] = [];
  const trusted = new Set<string>();
  // Each special file's blob, with every name it has.
  const special = new Map<string, Set<SpecialFile>>();
  let frontier: Want[] = [{ oid: tip, type }];

  while (frontier.length) {
    const rows = await found(d, [...new Set(frontier.map((w) => w.oid))].filter((o) => !typeOf.has(o)));
    const next: Want[] = [];

    for (const w of frontier) {
      const t = typeOf.get(w.oid) ?? rows.get(w.oid)?.type;

      if (t === undefined) return { ok: false, reason: `missing ${w.type ?? "object"} ${w.oid}` };

      if (w.type !== null && t !== w.type) return { ok: false, reason: `${w.oid} is a ${t}, not a ${w.type}` };

      const row = rows.get(w.oid);

      if (typeOf.has(w.oid) || !row) continue;

      typeOf.set(w.oid, t);

      if (!row.quarantined) {
        trusted.add(w.oid);
        continue;
      }

      checked.push(w.oid);

      if (row.zh === null) continue;

      const data = decompress(Buffer.from(row.zh, "hex"), row.size);
      const problem = fsckObject(t, data);

      if (problem !== null) return { ok: false, reason: `${t} ${w.oid}: ${problem}` };

      if (t === "tree") for (const f of specialFiles(data)) special.set(f.oid, (special.get(f.oid) ?? new Set()).add(f.kind));

      next.push(...named(t, data));
    }

    frontier = next;
  }

  // One at a time: each is at most a file's limit. The walk found them all.
  for (const [oid, kinds] of special) {
    const data = (await getObject(d, oid))?.data ?? Buffer.alloc(0);

    for (const kind of kinds) {
      const problem = specialFileProblem(kind, data);

      if (problem !== null) return { ok: false, reason: `blob ${oid}: ${problem}` };
    }
  }

  return { ok: true, checked, trusted };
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
