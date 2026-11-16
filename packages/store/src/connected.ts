// Before a ref moves, the graph it will name must be whole: every object it reaches exists and
// is of the type that names it. Every new object waits in quarantine until a ref move checks it;
// an object out of quarantine is known whole, so the walk stops there, as git's connectivity
// check stops at what the existing refs reach. A push's walk covers what it brought; a commit's,
// the few objects it wrote.
import { type ObjectType, parseCommit, parseTree, tagTarget, tagTargetType } from "./format/objects.js";
import { type Sql, marks } from "./sql.js";
import { decompress } from "./format/zlib.js";

const READ_BATCH = 400;

interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

export type Connectivity = { ok: true; checked: string[] } | { ok: false; reason: string };

// `zh`: a quarantined commit's, tree's or tag's content (hex, as storage.ts reads BLOBs), to walk on.
type FoundRow = { oid: string; type: ObjectType; size: number; quarantined: number; zh: string | null };

/** What a quarantined commit, tree or tag names: the objects a clone needs beside it. */
function named(type: ObjectType, data: Buffer): Want[] {
  if (type === "commit") {
    const c = parseCommit(data);

    return [{ oid: c.tree, type: "tree" }, ...c.parents.map((p): Want => ({ oid: p, type: "commit" }))];
  }

  if (type === "tag") {
    const target = tagTarget(data);

    return target ? [{ oid: target, type: tagTargetType(data) }] : [];
  }

  if (type !== "tree") return [];

  // A submodule (160000) names a commit of another repository.
  return parseTree(data).flatMap((e): Want[] => (e.mode === "160000" ? [] : [{ oid: e.oid, type: e.mode === "40000" ? "tree" : "blob" }]));
}

async function found(d: Sql, oids: string[]): Promise<Map<string, FoundRow>> {
  const out = new Map<string, FoundRow>();

  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);

    const rows = await d.execute<FoundRow>(
      `SELECT o.oid, o.type, o.size, q.oid IS NOT NULL AS quarantined, CASE WHEN q.oid IS NOT NULL AND o.type <> 'blob' THEN hex(o.z) END AS zh
       FROM objects o LEFT JOIN quarantine q ON q.oid = o.oid WHERE o.oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, r);
  }

  return out;
}

/**
 * Walks what `tip` reaches through quarantined objects. Ok with the quarantined objects it
 * found whole (for `release`), or the first missing or mistyped object.
 */
export async function checkConnected(d: Sql, tip: string, type: ObjectType | null): Promise<Connectivity> {
  const typeOf = new Map<string, ObjectType>();
  const checked: string[] = [];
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

      if (!row.quarantined) continue;

      checked.push(w.oid);

      if (row.zh !== null) next.push(...named(t, decompress(Buffer.from(row.zh, "hex"), row.size)));
    }

    frontier = next;
  }

  return { ok: true, checked };
}

/** Takes objects a ref move found whole out of quarantine. */
export async function release(d: Sql, oids: string[]) {
  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);

    await d.execute(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
  }
}
