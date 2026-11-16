// Refs: every move is compare-and-set, all of one call in one transaction, and lands only on a
// whole graph (connected.ts).
import { checkConnected, release } from "./connected.js";
import { ZERO } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { getRef } from "./storage.js";

/** Move `name` from `expect` to `to`; null is "doesn't exist" on either side. */
export interface RefMove {
  name: string;
  expect: string | null;
  to: string | null;
}

/** What moved. A host sends these as events. */
export interface RefChange {
  name: string;
  from: string | null;
  to: string | null;
}

export type RefResult = { name: string; ok: true; change: RefChange } | { name: string; ok: false; reason: string };

// git's check-ref-format, the parts a server needs: under refs/, no "..", no control characters
// or the characters git refuses, no empty or dot-led component, no trailing ".lock".
const REF = /^refs\/(?!.*\.\.)(?!.*\/\/)(?!.*\/\.)(?!.*@\{)[^\0-\x20\x7f~^:?*[\\]+(?<![./])(?<!\.lock)$/;

export const validRefName = (name: string) => REF.test(name);

/** Why `m` can't move now, or the quarantined objects it would publish. A branch must name a commit. */
async function checkMove(tx: Sql, m: RefMove, current: string | null): Promise<{ reason: string } | { checked: string[] }> {
  if (!validRefName(m.name)) return { reason: "invalid ref name" };

  if (current !== m.expect) return { reason: "stale info (ref moved)" };

  if (m.to === null) return { checked: [] };

  const c = await checkConnected(tx, m.to, m.name.startsWith("refs/heads/") ? "commit" : null);

  return c.ok ? { checked: c.checked } : { reason: c.reason };
}

/** Applies `moves` in `tx`: each moves only if it is still at `expect` and its target's graph is whole. */
export async function moveRefs(tx: Sql, moves: RefMove[]): Promise<RefResult[]> {
  const results: RefResult[] = [];

  for (const m of moves) {
    const current = await getRef(tx, m.name);
    const r = await checkMove(tx, m, current);

    if ("reason" in r) {
      results.push({ name: m.name, ok: false, reason: r.reason });
      continue;
    }

    await release(tx, r.checked);

    if (m.to === null) await tx.execute("DELETE FROM refs WHERE name = ?", m.name);
    else await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", m.name, m.to);

    results.push({ name: m.name, ok: true, change: { name: m.name, from: current, to: m.to } });
  }

  return results;
}

/** The changes among `results`: refs that moved to somewhere new. */
export const changesOf = (results: RefResult[]): RefChange[] =>
  results.flatMap((r) => (r.ok && r.change.from !== r.change.to ? [r.change] : []));

/** git's "0000…" for a missing ref, as null. */
export const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);
