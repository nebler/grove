// Garbage collection: deletes the objects no ref (and no pin) reaches, such as those a refused or
// killed push left. Works on a repository's SQLite only.
//
// Why it never deletes what a ref needs: an object dead when gc marked becomes reachable again
// only through a ref move or a new pin, and both advance the generation in their own
// transaction. gc reads the generation before marking and again inside every delete
// transaction; transactions run one at a time (sql.ts), so a delete that finds it unchanged
// runs before any such move, and one that finds it changed deletes nothing (GcRaced).
// Why it never fails a push or a copy: their objects are new, so no ref reaches them while gc
// marks. Every delete transaction first asks the host whether one is under way (`busy`), and
// deletes nothing if so; one that began after a delete stores its objects after it.
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseRawTree, tagTarget } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import { pinnedRoots } from "./pins.js";
import type { Log } from "./seams.js";
import { type Sql, inBatches, marks } from "./sql.js";
import { generation, getMeta } from "./storage.js";

// Each delete is its own transaction, well under Rivet's 128 MiB of changed pages.
const DELETE_BYTES = 32 << 20;
const DELETE_ROWS = 500;

/** Thrown inside a delete transaction when a ref moved or a pin was made after marking; nothing is deleted. */
export class GcRaced extends Error {}

/** The objects a commit, tag or tree points at; a tree's blobs are only marked, never loaded. */
function pointsAt(type: ObjectType, data: Buffer, seen: Set<string>): string[] {
  if (type === "commit") {
    const c = parseCommit(data);

    return [c.tree, ...c.parents];
  }

  if (type === "tag") {
    const target = tagTarget(data);

    return target ? [target] : [];
  }

  if (type !== "tree") return [];

  const next: string[] = [];

  for (const e of parseRawTree(data)) {
    if (e.mode === TREE_MODE) next.push(e.oid);
    else if (e.mode !== SUBMODULE_MODE) seen.add(e.oid);
  }

  return next;
}

/** Every object reachable from `roots`: commits, tags, trees and the blobs the trees name (blobs never read). */
export async function reachable(d: Sql, roots: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  let frontier = roots;

  while (frontier.length) {
    const next: string[] = [];

    await inBatches([...new Set(frontier)].filter((o) => !seen.has(o)), async (part) => {
      const rows = await d.execute<{ oid: string; type: ObjectType; size: number; zh: string }>(
        `SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) {
        seen.add(r.oid);
        next.push(...pointsAt(r.type, decompress(Buffer.from(r.zh, "hex"), r.size), seen));
      }
    });

    frontier = next;
  }

  return seen;
}

export interface GcResult {
  reachable: number;
  deleted: number;
  ms: number;
}

/** What marking found: the dead (oid -> size), and the live objects still in quarantine. */
interface Marked {
  live: Set<string>;
  dead: Map<string, number>;
  held: string[];
}

async function mark(d: Sql): Promise<Marked> {
  const refs = await d.execute<{ oid: string }>("SELECT oid FROM refs");
  const live = await reachable(d, [...refs.map((r) => r.oid), ...(await pinnedRoots(d))]);
  const dead = new Map<string, number>();

  for (const r of await d.execute<{ oid: string; size: number }>("SELECT oid, size FROM objects")) {
    if (!live.has(r.oid)) dead.set(r.oid, r.size);
  }

  // A delta row of a dead object (or one whose object is already gone) goes too.
  for (const r of await d.execute<{ oid: string; size: number }>("SELECT oid, size FROM deltas")) {
    if (!live.has(r.oid) && !dead.has(r.oid)) dead.set(r.oid, r.size);
  }

  const held = (await d.execute<{ oid: string }>("SELECT oid FROM quarantine")).flatMap((r) => (live.has(r.oid) ? [r.oid] : []));

  return { live, dead, held };
}

/** Splits the dead into delete batches of about DELETE_BYTES or DELETE_ROWS. */
function batchesOf(dead: Map<string, number>): string[][] {
  const out: string[][] = [[]];
  let size = 0;

  for (const [oid, n] of dead) {
    const last = out.at(-1) ?? [];

    if (last.length && (size + n > DELETE_BYTES || last.length >= DELETE_ROWS)) {
      out.push([oid]);
      size = n;
    } else {
      last.push(oid);
      size += n;
    }
  }

  return out;
}

export interface GcContext {
  log: Log;
  /** Why gc must not delete now (a push or a copy under way), or null; asked inside each delete transaction. */
  busy(tx: Sql): Promise<string | null>;
}

/**
 * Marks what the refs and pins reach, then deletes everything else in batches, each in a
 * transaction that first checks the generation and that nothing is `busy`. The first one also puts every dead object back
 * into quarantine, so a gc stopped half-way never leaves an object counted whole without the
 * objects it names, and takes live ones out of it (a ref reaches them, so they are whole). The
 * last one clears the repository's gc mark, if no write set it again meanwhile.
 */
export async function collectGarbage(d: Sql, { log, busy }: GcContext): Promise<GcResult> {
  const t = performance.now();
  const gen = await generation(d);
  const flag = await getMeta(d, "gcNeeded");
  const { live, dead, held } = await mark(d);
  const batches = batchesOf(dead);
  let deleted = 0;

  for (const [i, b] of batches.entries()) {
    await d.transaction(async (tx) => {
      if ((await generation(tx)) !== gen) throw new GcRaced("a ref moved or a read began during gc");

      const why = await busy(tx);

      if (why !== null) throw new GcRaced(why);

      if (i === 0) {
        await inBatches([...dead.keys()], async (part) => {
          await tx.execute(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(part.length)})`, ...part);
        });
        await inBatches(held, async (part) => {
          await tx.execute(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
        });
      }

      if (b.length) {
        for (const table of ["objects", "deltas", "quarantine"]) await tx.execute(`DELETE FROM ${table} WHERE oid IN (${marks(b.length)})`, ...b);
      }

      if (i === batches.length - 1 && flag !== null) await tx.execute("DELETE FROM meta WHERE k = 'gcNeeded' AND v = ?", flag);
    });
    deleted += b.length;
  }

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable: live.size, deleted, ms });

  return { reachable: live.size, deleted, ms };
}
