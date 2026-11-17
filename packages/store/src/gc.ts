// Garbage collection: deletes the objects no ref or pin reaches, such as a refused push's.
//
// It never deletes what a ref needs: a dead object becomes reachable again only through a ref
// move or a new pin, and both advance the generation in their transaction. gc reads it before
// marking and again in each of its transactions, which run one at a time (sql.ts): one that finds
// it changed changes nothing (GcRaced).
// It never deletes a push's or a copy's objects: no ref reaches them yet, so each transaction
// first asks the host whether one is under way (`busy`).
import { MOVE_ROWS, quarantine, release } from "./connected.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseRawTree, tagTarget } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import { pinnedRoots } from "./pins.js";
import type { Log } from "./seams.js";
import { type Sql, chunks, inBatches, marks } from "./sql.js";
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

/**
 * Every object reachable from `roots`: commits, tags, trees and the blobs the trees name (blobs
 * never read). The walk stops at objects in `known`, which it leaves out.
 */
export async function reachable(d: Sql, roots: string[], known: ReadonlySet<string> = new Set()): Promise<Set<string>> {
  const seen = new Set<string>();
  let frontier = roots;

  while (frontier.length) {
    const next: string[] = [];

    await inBatches([...new Set(frontier)].filter((o) => !seen.has(o) && !known.has(o)), async (part) => {
      const rows = await d.execute<{ oid: string; type: ObjectType; size: number; zh: string }>(
        `SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) {
        seen.add(r.oid);

        // A loop, not push(...): a tree's entries can outnumber what a call takes as arguments.
        for (const o of pointsAt(r.type, decompress(Buffer.from(r.zh, "hex"), r.size), seen)) next.push(o);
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

/** What marking found. */
interface Marked {
  /** What the refs reach, and what only pins (reads under way) keep. */
  byRefs: Set<string>;
  byPins: Set<string>;
  /** The rest (oid -> size). */
  dead: Map<string, number>;
  /** Objects in quarantine that a ref reaches. */
  held: string[];
}

async function mark(d: Sql): Promise<Marked> {
  const refs = await d.execute<{ oid: string }>("SELECT oid FROM refs");
  const byRefs = await reachable(d, refs.map((r) => r.oid));
  const byPins = await reachable(d, await pinnedRoots(d), byRefs);
  const live = (oid: string) => byRefs.has(oid) || byPins.has(oid);
  const dead = new Map<string, number>();

  for (const r of await d.execute<{ oid: string; size: number }>("SELECT oid, size FROM objects")) {
    if (!live(r.oid)) dead.set(r.oid, r.size);
  }

  // A delta row of a dead object (or one whose object is already gone) goes too.
  for (const r of await d.execute<{ oid: string; size: number }>("SELECT oid, size FROM deltas")) {
    if (!live(r.oid) && !dead.has(r.oid)) dead.set(r.oid, r.size);
  }

  const held = (await d.execute<{ oid: string }>("SELECT oid FROM quarantine")).flatMap((r) => (byRefs.has(r.oid) ? [r.oid] : []));

  return { byRefs, byPins, dead, held };
}

/** Splits the dead into delete batches of about DELETE_BYTES or DELETE_ROWS; none for none. */
function batchesOf(dead: Map<string, number>): string[][] {
  const out: string[][] = [];
  let size = 0;

  for (const [oid, n] of dead) {
    const last = out.at(-1);

    if (!last || size + n > DELETE_BYTES || last.length >= DELETE_ROWS) {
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
  /** Why gc must not change anything now (a push or a copy under way), or null; asked inside each of its transactions. */
  busy(tx: Sql): Promise<string | null>;
}

/**
 * Marks what the refs and pins reach, then, a transaction per step: puts every dead object back
 * into quarantine (so a gc stopped half-way never leaves an object counted whole without the
 * objects it names), takes what a ref reaches out of it, and deletes the dead in batches. What
 * only a pin keeps stays as it is, and so does the gc mark, for the gc after the read ends; the
 * last step clears the mark otherwise, unless a write set it again meanwhile.
 */
export async function collectGarbage(d: Sql, { log, busy }: GcContext): Promise<GcResult> {
  const t = performance.now();
  const gen = await generation(d);
  const flag = await getMeta(d, "gcNeeded");
  const { byRefs, byPins, dead, held } = await mark(d);

  const steps: ((tx: Sql) => Promise<void>)[] = [
    ...chunks([...dead.keys()], MOVE_ROWS).map((part) => (tx: Sql) => quarantine(tx, part)),
    ...chunks(held, MOVE_ROWS).map((part) => (tx: Sql) => release(tx, part)),
    ...batchesOf(dead).map((b) => async (tx: Sql) => {
      for (const table of ["objects", "deltas", "quarantine", "special"]) await tx.execute(`DELETE FROM ${table} WHERE oid IN (${marks(b.length)})`, ...b);
    }),
  ];

  if (flag !== null && byPins.size === 0) steps.push(async (tx) => {
    await tx.execute("DELETE FROM meta WHERE k = 'gcNeeded' AND v = ?", flag);
  });

  for (const step of steps) {
    await d.transaction(async (tx) => {
      if ((await generation(tx)) !== gen) throw new GcRaced("a ref moved or a read began during gc");

      const why = await busy(tx);

      if (why !== null) throw new GcRaced(why);

      await step(tx);
    });
  }

  const deleted = dead.size;
  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable: byRefs.size + byPins.size, deleted, ms });

  return { reachable: byRefs.size + byPins.size, deleted, ms };
}
