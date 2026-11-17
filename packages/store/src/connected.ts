// Before a ref moves, the graph it will name must be whole and well formed: every object it
// reaches exists, is of the type that names it, and (a commit, tree or tag) passes git's strict
// checks (format/fsck.ts). Every new object waits in quarantine until a ref move checks it; an
// object out of quarantine is known whole, so the walk stops there, as git's connectivity check
// stops at what the existing refs reach. A push's walk covers what it brought; a commit's, the
// few objects it wrote. A new tree's .gitmodules and .gitattributes are read and checked too,
// new or not, as git's fsck_finish does.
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
  const special = new Map<string, SpecialFile>();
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

      if (t === "tree") for (const f of specialFiles(data)) special.set(f.oid, f.kind);

      next.push(...named(t, data));
    }

    frontier = next;
  }

  // One at a time: each is at most a file's limit. The walk found them all.
  for (const [oid, kind] of special) {
    const problem = specialFileProblem(kind, (await getObject(d, oid))?.data ?? Buffer.alloc(0));

    if (problem !== null) return { ok: false, reason: `blob ${oid}: ${problem}` };
  }

  return { ok: true, checked, trusted };
}

/** Takes objects a ref move found whole out of quarantine. */
export async function release(d: Sql, oids: string[]) {
  await inBatches(oids, async (part) => {
    await d.execute(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
  });
}
