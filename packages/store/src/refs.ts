// Refs: every move is compare-and-set, all of one call in one transaction, and lands only on a
// whole graph (connected.ts). Each call that moves a ref advances the repository's generation, in
// the same transaction, which is how gc learns a ref moved under it (gc.ts).
import { checkConnected, release } from "./connected.js";
import { ConflictError } from "./errors.js";
import { ZERO } from "./format/objects.js";
import type { Sql } from "./sql.js";
import { bumpGeneration, getRef, getRefs, needGc } from "./storage.js";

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

/**
 * git's check-ref-format, for a full ref name: under refs/; no component empty, starting with
 * "." or ending in ".lock"; no "..", "@{", control characters, space or any of ~ ^ : ? * [ \;
 * not ending in "/" or ".".
 */
export function validRefName(name: string): boolean {
  if (!name.startsWith("refs/") || name.endsWith(".") || name.includes("..") || name.includes("@{")) return false;

  if (/[\0-\x20\x7f~^:?*[\\]/.test(name)) return false;

  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

/** Why `m` can't move now, or what checking its target found. A branch must name a commit. */
async function checkMove(tx: Sql, m: RefMove, current: string | null): Promise<{ reason: string } | { checked: string[]; trusted: Set<string> }> {
  if (!validRefName(m.name)) return { reason: "invalid ref name" };

  if (current !== m.expect) return { reason: "stale info (ref moved)" };

  if (m.to === null) return { checked: [], trusted: new Set() };

  if (current === null) {
    // A ref can't sit where another ref's directory is, or under one: git keeps refs as files.
    const [clash] = await tx.execute<{ name: string }>(
      "SELECT name FROM refs WHERE (? > name || '/' AND ? < name || '0') OR (name > ? || '/' AND name < ? || '0') LIMIT 1",
      m.name, m.name, m.name, m.name);

    if (clash) return { reason: `conflicts with ${clash.name}` };
  }

  const c = await checkConnected(tx, m.to, m.name.startsWith("refs/heads/") ? "commit" : null);

  return c.ok ? { checked: c.checked, trusted: c.trusted } : { reason: c.reason };
}

/**
 * Applies `moves` in `tx`: each moves only if it is still at `expect` and its target's graph is
 * whole; the others are refused, each on its own. Deletions go first, so one call can replace a
 * ref with one under its name. A move that may leave history no ref reaches (a deletion, or a
 * target whose walk never met the old one) marks the repository as needing gc.
 */
export async function moveRefs(tx: Sql, moves: RefMove[]): Promise<RefResult[]> {
  const results = new Map<RefMove, RefResult>();
  let orphans = false;

  for (const m of [...moves.filter((x) => x.to === null), ...moves.filter((x) => x.to !== null)]) {
    const current = await getRef(tx, m.name);
    const r = await checkMove(tx, m, current);

    if ("reason" in r) {
      results.set(m, { name: m.name, ok: false, reason: r.reason });
      continue;
    }

    await release(tx, r.checked);

    if (m.to === null) await tx.execute("DELETE FROM refs WHERE name = ?", m.name);
    else await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", m.name, m.to);

    if (current !== null && current !== m.to && !r.checked.includes(current) && !r.trusted.has(current)) orphans = true;

    results.set(m, { name: m.name, ok: true, change: { name: m.name, from: current, to: m.to } });
  }

  if ([...results.values()].some((r) => r.ok)) await bumpGeneration(tx);

  if (orphans) await needGc(tx);

  return moves.map((m) => results.get(m) ?? { name: m.name, ok: false, reason: "not applied" });
}

/** Deletes every ref but `keep`, after putting every object back into quarantine (Repository.keepOnly). */
export async function keepOnly(d: Sql, keep: string): Promise<void> {
  const drop = [...(await getRefs(d))].flatMap(([name, oid]) => (name === keep ? [] : [{ name, expect: oid, to: null }]));

  if (!drop.length) return;

  await d.execute("INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects");
  await d.transaction(async (tx) => {
    const refused = (await moveRefs(tx, drop)).find((r) => !r.ok);

    if (refused) throw new ConflictError(refused.name, null, null);

    await needGc(tx);
  });
}

/** The changes among `results`: refs that moved to somewhere new. */
export const changesOf = (results: RefResult[]): RefChange[] =>
  results.flatMap((r) => (r.ok && r.change.from !== r.change.to ? [r.change] : []));

/** git's "0000…" for a missing ref, as null. */
export const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);
