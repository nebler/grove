// Pins: reads under way (a copy of this repository, a fetch) that keep what their roots reach
// from gc until they end or expire. Making or extending one advances the generation in its
// transaction, so a gc that marked before it gives up rather than delete what it pinned (gc.ts).
// A pin's roots are rows of `pinned`, so a large one (a copy's every ref) is written a page at a time.
import { randomBytes } from "node:crypto";
import { MOVE_ROWS } from "./connected.js";
import { type Sql, inBatches } from "./sql.js";
import { bumpGeneration } from "./storage.js";

/** A pin outlives its last renewal by this much; a read that stalls longer may lose objects to gc. */
export const PIN_MS = 10 * 60_000;

/** Begins a pin with no roots yet, in `tx`; its id. */
export async function startPin(tx: Sql): Promise<string> {
  const id = randomBytes(16).toString("hex");

  await tx.execute("INSERT INTO exports (id, roots, expires) VALUES (?, '', ?)", id, Date.now() + PIN_MS);
  await bumpGeneration(tx);

  return id;
}

/** Adds `roots` to pin `id`, in `tx`. */
export async function pinRoots(tx: Sql, id: string, roots: string[]): Promise<void> {
  if (!roots.length) return;

  await inBatches(roots, async (part) => {
    await tx.execute(`INSERT OR IGNORE INTO pinned (id, oid) VALUES ${part.map(() => "(?, ?)").join(",")}`, ...part.flatMap((oid) => [id, oid]));
  }, 200);
  await bumpGeneration(tx);
}

/**
 * Pins the roots `rootsOf` reads, in the transaction that makes the pin, so they are read and
 * pinned at one point; returns the pin's id and the roots.
 */
export async function pin(d: Sql, rootsOf: (tx: Sql) => Promise<string[]>): Promise<{ id: string; roots: string[] }> {
  return d.transaction(async (tx) => {
    const roots = await rootsOf(tx);
    const id = await startPin(tx);

    await pinRoots(tx, id, roots);

    return { id, roots };
  });
}

/** Adds the roots `rootsOf` reads to pin `id`, in the transaction that reads them; returns them. */
export async function extendPin(d: Sql, id: string, rootsOf: (tx: Sql) => Promise<string[]>): Promise<string[]> {
  return d.transaction(async (tx) => {
    const roots = await rootsOf(tx);

    await pinRoots(tx, id, roots);

    return roots;
  });
}

/** Renews pin `id`; false if it has expired or never was. */
export async function renewPin(d: Sql, id: string): Promise<boolean> {
  return (await d.execute("UPDATE exports SET expires = ? WHERE id = ? AND expires > ? RETURNING id", Date.now() + PIN_MS, id, Date.now())).length > 0;
}

/** Ends pin `id`; its roots go with the next `pinnedRoots`. */
export async function unpin(d: Sql, id: string): Promise<void> {
  await d.execute("DELETE FROM exports WHERE id = ?", id);
}

/** The roots pins keep from gc. Expired pins are dropped first, and the roots of ended ones MOVE_ROWS a statement. */
export async function pinnedRoots(d: Sql): Promise<string[]> {
  await d.execute("DELETE FROM exports WHERE expires <= ?", Date.now());

  const ended = "SELECT rowid FROM pinned WHERE id NOT IN (SELECT id FROM exports) LIMIT ?";

  for (let n = MOVE_ROWS; n === MOVE_ROWS;) n = (await d.execute(`DELETE FROM pinned WHERE rowid IN (${ended}) RETURNING 1`, MOVE_ROWS)).length;

  return (await d.execute<{ oid: string }>("SELECT DISTINCT oid FROM pinned WHERE id IN (SELECT id FROM exports)")).map((r) => r.oid);
}
