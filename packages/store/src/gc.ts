// Garbage collection: deletes the objects no ref reaches, such as those a push left when it was
// killed between its object batches and its ref update. Works on a repository's SQLite only.
import { exportRoots } from "./copy.js";
import { type ObjectType, parseCommit, parseTree, tagTarget } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import type { Log } from "./seams.js";
import { type Sql, marks } from "./sql.js";

const READ_BATCH = 400;

// Each delete is its own transaction, well under Rivet's 128 MiB of changed pages.
const DELETE_BYTES = 32 << 20;
const DELETE_ROWS = 500;

async function inBatches(oids: string[], n: number, fn: (part: string[]) => Promise<void>) {
  for (let i = 0; i < oids.length; i += n) await fn(oids.slice(i, i + n));
}

/** Thrown inside a delete transaction when a write began after marking; nothing is deleted. */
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

  for (const e of parseTree(data)) {
    if (e.mode === "40000") next.push(e.oid);
    else if (e.mode !== "160000") seen.add(e.oid);
  }

  return next;
}

/** Every object reachable from `roots`: commits, tags, trees and the blobs the trees name. */
async function reachable(d: Sql, roots: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  let frontier = roots;

  while (frontier.length) {
    const want = [...new Set(frontier)].filter((o) => !seen.has(o));
    const next: string[] = [];

    for (let i = 0; i < want.length; i += READ_BATCH) {
      const part = want.slice(i, i + READ_BATCH);

      const rows = await d.execute<{ oid: string; type: ObjectType; size: number; zh: string }>(
        `SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) {
        seen.add(r.oid);
        next.push(...pointsAt(r.type, decompress(Buffer.from(r.zh, "hex"), r.size), seen));
      }
    }

    frontier = next;
  }

  return seen;
}

export interface GcResult {
  reachable: number;
  deleted: number;
  ms: number;
}

/**
 * Marks what the refs reach, then deletes everything else in batches. `unchanged` is checked
 * inside each delete transaction: if a push or commit began since marking, an object it uses
 * may look unreachable, so the batch is rolled back and GcRaced thrown. Each batch only removes
 * unreachable objects, so a gc killed half-way leaves a consistent repository.
 */
export async function collectGarbage(d: Sql, log: Log, unchanged: () => boolean): Promise<GcResult> {
  const t = performance.now();
  const refs = await d.execute<{ oid: string }>("SELECT oid FROM refs");
  // A copy of this repository under way still needs what the refs it captured reached.
  const live = await reachable(d, [...refs.map((r) => r.oid), ...(await exportRoots(d))]);
  const dead = new Map<string, number>();

  for (const r of await d.execute<{ oid: string; size: number }>("SELECT oid, size FROM objects")) {
    if (!live.has(r.oid)) dead.set(r.oid, r.size);
  }

  // A delta row of a dead object (or one whose object is already gone) goes too.
  for (const r of await d.execute<{ oid: string; size: number }>("SELECT oid, size FROM deltas")) {
    if (!live.has(r.oid) && !dead.has(r.oid)) dead.set(r.oid, r.size);
  }

  // A dead object may be out of quarantine (a deleted branch's) while its children go first:
  // all of them go back into quarantine before anything is deleted, so a gc killed half-way
  // never leaves an object that counts as whole without the objects it names.
  await inBatches([...dead.keys()], DELETE_ROWS, async (b) => {
    await d.execute(`INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects WHERE oid IN (${marks(b.length)})`, ...b);
  });

  let batch: string[] = [];
  let size = 0;
  let deleted = 0;

  const flush = async () => {
    const b = batch;

    batch = [];
    size = 0;
    await d.transaction(async (tx) => {
      if (!unchanged()) throw new GcRaced("a write began during gc");

      for (const table of ["objects", "deltas", "quarantine"]) await tx.execute(`DELETE FROM ${table} WHERE oid IN (${marks(b.length)})`, ...b);
    });
    deleted += b.length;
  };

  for (const [oid, n] of dead) {
    batch.push(oid);
    size += n;

    if (size >= DELETE_BYTES || batch.length >= DELETE_ROWS) await flush();
  }

  if (batch.length) await flush();

  const ms = Math.round(performance.now() - t);

  log.info("gc done", { reachable: live.size, deleted, ms });

  return { reachable: live.size, deleted, ms };
}
