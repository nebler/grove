// Pins: reads under way (a copy of this repository, a fetch) that keep what their roots reach
// from gc until they end or expire. Making one advances the generation in its transaction, so a
// gc that marked before it gives up rather than delete what it pinned (gc.ts).
import { randomBytes } from "node:crypto";
import type { Sql } from "./sql.js";
import { bumpGeneration } from "./storage.js";

/** A pin outlives its last renewal by this much; a read that stalls longer may lose objects to gc. */
export const PIN_MS = 10 * 60_000;

/**
 * Pins the roots `rootsOf` reads, in the transaction that makes the pin, so they are read and
 * pinned at one point; returns the pin's id and the roots.
 */
export async function pin(d: Sql, rootsOf: (tx: Sql) => Promise<string[]>): Promise<{ id: string; roots: string[] }> {
  const id = randomBytes(16).toString("hex");

  return d.transaction(async (tx) => {
    const roots = await rootsOf(tx);

    await tx.execute("INSERT INTO exports (id, roots, expires) VALUES (?, ?, ?)", id, roots.join(" "), Date.now() + PIN_MS);
    await bumpGeneration(tx);

    return { id, roots };
  });
}

/** Adds the roots `rootsOf` reads to pin `id`, in the transaction that reads them; returns them. */
export async function extendPin(d: Sql, id: string, rootsOf: (tx: Sql) => Promise<string[]>): Promise<string[]> {
  return d.transaction(async (tx) => {
    const roots = await rootsOf(tx);

    if (roots.length) {
      await tx.execute("UPDATE exports SET roots = roots || ' ' || ? WHERE id = ?", roots.join(" "), id);
      await bumpGeneration(tx);
    }

    return roots;
  });
}

/** Renews pin `id`; false if it has expired or never was. */
export async function renewPin(d: Sql, id: string): Promise<boolean> {
  return (await d.execute("UPDATE exports SET expires = ? WHERE id = ? AND expires > ? RETURNING id", Date.now() + PIN_MS, id, Date.now())).length > 0;
}

export async function unpin(d: Sql, id: string): Promise<void> {
  await d.execute("DELETE FROM exports WHERE id = ?", id);
}

/** The roots pins keep from gc; expired pins are dropped. */
export async function pinnedRoots(d: Sql): Promise<string[]> {
  await d.execute("DELETE FROM exports WHERE expires <= ?", Date.now());

  return (await d.execute<{ roots: string }>("SELECT roots FROM exports")).flatMap((r) => r.roots.split(" ").filter(Boolean));
}
