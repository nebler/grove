// Refs: every move is compare-and-set, all of one call in one transaction.
import { ZERO } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { getRef, hasObject } from "./storage.js";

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

/** Applies `moves` in `tx`: each moves only if it is still at `expect` and its target exists. */
export async function moveRefs(tx: Sql, moves: RefMove[]): Promise<RefResult[]> {
  const results: RefResult[] = [];

  for (const m of moves) {
    const current = await getRef(tx, m.name);

    if (!validRefName(m.name)) results.push({ name: m.name, ok: false, reason: "invalid ref name" });
    else if (current !== m.expect) results.push({ name: m.name, ok: false, reason: "stale info (ref moved)" });
    else if (m.to !== null && !(await hasObject(tx, m.to))) results.push({ name: m.name, ok: false, reason: "missing object" });
    else {
      if (m.to === null) await tx.execute("DELETE FROM refs WHERE name = ?", m.name);
      else await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", m.name, m.to);

      results.push({ name: m.name, ok: true, change: { name: m.name, from: current, to: m.to } });
    }
  }

  return results;
}

/** The changes among `results`: refs that moved to somewhere new. */
export const changesOf = (results: RefResult[]): RefChange[] =>
  results.flatMap((r) => (r.ok && r.change.from !== r.change.to ? [r.change] : []));

/** git's "0000…" for a missing ref, as null. */
export const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);
