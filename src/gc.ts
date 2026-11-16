// Garbage collection: deletes the objects no ref reaches, such as those a push left when it was
// killed between its object batches and its ref update. Works on a repository's SQLite only.
import { inflateSync } from "node:zlib";
import { fit, parseCommit, parseTree } from "./git.ts";
import type { Db } from "./serve.ts";

type Tx = (fn: (tx: Db) => Promise<void>) => Promise<void>;

const READ_BATCH = 400;
// Each delete is its own transaction, well under Rivet's 128 MiB of changed pages.
const DELETE_BYTES = 32 << 20;
const DELETE_ROWS = 500;

/** Thrown inside a delete transaction when a write began after marking; nothing is deleted. */
export class GcRaced extends Error {}

/** Every object reachable from `roots`: commits, tags, trees and the blobs the trees name. */
async function reachable(d: Db, roots: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  let frontier = roots;
  while (frontier.length) {
    const want = [...new Set(frontier)].filter((o) => !seen.has(o));
    const next: string[] = [];
    for (let i = 0; i < want.length; i += READ_BATCH) {
      const part = want.slice(i, i + READ_BATCH);
      // Blobs are never loaded: a tree says which of its entries are blobs.
      const rows = await d.execute(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${part.map(() => "?").join(",")})`, ...part);
      for (const r of rows) {
        const oid = r.oid as string;
        seen.add(oid);
        const data = inflateSync(Buffer.from(r.zh as string, "hex"), fit(r.size as number));
        if (r.type === "commit") { const c = parseCommit(data); next.push(c.tree, ...c.parents); }
        else if (r.type === "tag") { const m = /^object ([0-9a-f]{40})/.exec(data.toString("latin1")); if (m) next.push(m[1]); }
        else if (r.type === "tree") {
          for (const e of parseTree(data)) {
            if (e.mode === "40000") next.push(e.oid);
            else if (e.mode !== "160000") seen.add(e.oid);
          }
        }
      }
    }
    frontier = next;
  }
  return seen;
}

/**
 * Marks what the refs reach, then deletes everything else in batches. `unchanged` is checked
 * inside each delete transaction: if a push or commit began since marking, an object it uses
 * may look unreachable, so the batch is rolled back and GcRaced thrown. Each batch only removes
 * unreachable objects, so a gc killed half-way leaves a consistent repository.
 */
export async function collectGarbage(d: Db, transaction: Tx, unchanged: () => boolean) {
  const t = performance.now();
  const refs = await d.execute("SELECT oid FROM refs");
  const live = await reachable(d, refs.map((r) => r.oid as string));
  const dead = new Map<string, number>();
  for (const r of await d.execute("SELECT oid, size FROM objects")) if (!live.has(r.oid as string)) dead.set(r.oid as string, r.size as number);
  // A delta row of a dead object (or one whose object is already gone) goes too.
  for (const r of await d.execute("SELECT oid, size FROM deltas")) if (!live.has(r.oid as string) && !dead.has(r.oid as string)) dead.set(r.oid as string, r.size as number);

  let batch: string[] = [];
  let bytes = 0;
  let deleted = 0;
  const flush = async () => {
    const b = batch; batch = []; bytes = 0;
    const marks = b.map(() => "?").join(",");
    await transaction(async (tx) => {
      if (!unchanged()) throw new GcRaced("a write began during gc");
      await tx.execute(`DELETE FROM objects WHERE oid IN (${marks})`, ...b);
      await tx.execute(`DELETE FROM deltas WHERE oid IN (${marks})`, ...b);
    });
    deleted += b.length;
  };
  for (const [oid, size] of dead) {
    batch.push(oid); bytes += size;
    if (bytes >= DELETE_BYTES || batch.length >= DELETE_ROWS) await flush();
  }
  if (batch.length) await flush();
  const ms = Math.round(performance.now() - t);
  console.log(`GC kept ${live.size} reachable objects, deleted ${deleted}, in ${ms} ms`);
  return { reachable: live.size, deleted, ms };
}
