// Refs: every move is compare-and-set, all of one call in one transaction, and lands only on a
// whole graph (connected.ts). Each call that moves a ref advances the repository's generation, in
// the same transaction, which is how gc learns a ref moved under it (gc.ts).
import type { Budget } from "./budget.js";
import { checkConnected, release } from "./connected.js";
import { type ObjectType, ZERO } from "./format/objects.js";
import { type Sql, marks } from "./sql.js";
import { bumpGeneration, bumpRefsVersion, getRef, needGc } from "./storage.js";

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

// git keeps a ref as a file: Linux's PATH_MAX. Also bounds the lookups a new ref's place takes.
const MAX_REF_NAME = 4096;

/**
 * git's check-ref-format, for a full ref name: under refs/; no component empty, starting with
 * "." or ending in ".lock"; no "..", "@{", control characters, space or any of ~ ^ : ? * [ \;
 * not ending in "/" or "."; and at most MAX_REF_NAME bytes.
 */
export function validRefName(name: string): boolean {
  if (Buffer.byteLength(name) > MAX_REF_NAME) return false;

  if (!name.startsWith("refs/") || name.endsWith(".") || name.includes("..") || name.includes("@{")) return false;

  if (/[\0-\x20\x7f~^:?*[\\]/.test(name)) return false;

  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

/**
 * Charges a host's moves to the budget's `commands` before any is looked at, each as git's ref
 * update line would be (`old new name`, at least 82 bytes): one call moves no more than a push may.
 */
export function chargeMoves(moves: RefMove[], budget: Budget) {
  for (const m of moves) budget.charge("commands", 82 + Buffer.byteLength(m.name));
}

/** Why `m` can't move now, or what checking its target found. A branch must name a commit. */
async function checkMove(tx: Sql, m: RefMove, current: string | null, left: Budget): Promise<{ reason: string } | { checked: string[]; reached: ReadonlyMap<string, ObjectType> }> {
  if (!validRefName(m.name)) return { reason: "invalid ref name" };

  if (current !== m.expect) return { reason: "stale info (ref moved)" };

  if (m.to === null) return { checked: [], reached: new Map() };

  if (current === null) {
    // A ref can't sit where another ref's directory is, or under one: git keeps refs as files.
    // Lookups by the primary key: a ref at one of its directories, or one under its own name
    // (names under `x/` sort between `x/` and `x0`, since '0' is the byte after '/').
    const dirs = [...m.name.matchAll(/\//g)].slice(1).map((s) => m.name.slice(0, s.index));

    const [clash] = await tx.execute<{ name: string }>(
      `SELECT name FROM refs WHERE name IN (${marks(dirs.length)}) OR (name > ? AND name < ?) LIMIT 1`, ...dirs, `${m.name}/`, `${m.name}0`);

    if (clash) return { reason: `conflicts with ${clash.name}` };
  }

  const c = await checkConnected(tx, [{ oid: m.to, type: m.name.startsWith("refs/heads/") ? "commit" : null }], { budget: left });

  return c.ok ? { checked: c.checked, reached: c.reached } : { reason: c.reason };
}

/**
 * Applies `moves` in `tx`: each moves only if it is still at `expect` and its target's graph is
 * whole; the others are refused, each on its own. Deletions go first, so one call can replace a
 * ref with one under its name. A move that may leave history no ref reaches (a deletion, or a
 * target whose walk never met the old one) marks the repository as needing gc. The moves share
 * the call's budget for what their walks read (connected.ts).
 */
export async function moveRefs(tx: Sql, moves: RefMove[], budget: Budget): Promise<RefResult[]> {
  const results = new Map<RefMove, RefResult>();
  let orphans = false;

  for (const m of [...moves.filter((x) => x.to === null), ...moves.filter((x) => x.to !== null)]) {
    const current = await getRef(tx, m.name);
    const r = await checkMove(tx, m, current, budget);

    if ("reason" in r) {
      results.set(m, { name: m.name, ok: false, reason: r.reason });
      continue;
    }

    await release(tx, r.checked);

    if (m.to === null) await tx.execute("DELETE FROM refs WHERE name = ?", m.name);
    else await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", m.name, m.to);

    if (current !== null && current !== m.to && !r.reached.has(current)) orphans = true;

    results.set(m, { name: m.name, ok: true, change: { name: m.name, from: current, to: m.to } });
  }

  if ([...results.values()].some((r) => r.ok)) {
    await bumpGeneration(tx);
    await bumpRefsVersion(tx);
  }

  if (orphans) await needGc(tx);

  return moves.map((m) => results.get(m) ?? { name: m.name, ok: false, reason: "not applied" });
}

/** The changes among `results`: refs that moved to somewhere new. */
export const changesOf = (results: RefResult[]): RefChange[] =>
  results.flatMap((r) => (r.ok && r.change.from !== r.change.to ? [r.change] : []));

/** git's "0000…" for a missing ref, as null. */
export const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);
