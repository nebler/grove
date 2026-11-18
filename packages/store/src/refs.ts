// Refs: every move is compare-and-set, all of one call in one transaction, and lands only on a
// whole graph (connected.ts).
import { type PushedObjects, checkConnected, publish } from "./connected.js";
import type { Db } from "./db.js";
import { InputError, LimitError } from "./errors.js";
import { type ObjectType, ZERO } from "./format/objects.js";
import { markGcNeeded } from "./storage.js";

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
export const MAX_REF_NAME = 4096;

/** Whether `s` is over `max` bytes as UTF-8: a string longer than that is, without being scanned. */
export const overBytes = (s: string, max: number) => s.length > max || Buffer.byteLength(s) > max;

const OID = /^[0-9a-f]{40}$/;

export const isOid = (s: string) => s.length === 40 && OID.test(s);

/**
 * git's check-ref-format, for a full ref name: under refs/; no component empty, starting with
 * "." or ending in ".lock"; no "..", "@{", control characters, space or any of ~ ^ : ? * [ \;
 * not ending in "/" or "."; and at most MAX_REF_NAME bytes.
 */
export function validRefName(name: string): boolean {
  if (overBytes(name, MAX_REF_NAME)) return false;

  if (!name.startsWith("refs/") || name.endsWith(".") || name.includes("..") || name.includes("@{")) return false;

  if (/[\0-\x20\x7f~^:?*[\\]/.test(name)) return false;

  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

/**
 * Refuses moves no push could carry, before any is looked at: an id that isn't one, or more in all
 * than `maxBytes` of git's ref update lines (`old new name`, 82 bytes and the name). A name too
 * long to be a ref counts as one byte past the limit: it is refused on its own (`moveRefs`).
 */
export function checkMoves(moves: RefMove[], maxBytes: number) {
  let n = 0;

  for (const m of moves) {
    for (const oid of [m.expect, m.to]) if (oid !== null && !isOid(oid)) throw new InputError(`not an object id: ${oid.slice(0, 100)}`);

    n += 82 + (m.name.length > MAX_REF_NAME ? MAX_REF_NAME + 1 : Buffer.byteLength(m.name));

    if (n > maxBytes) throw new LimitError(`ref updates over ${maxBytes / 1024} KiB`);
  }
}

/** Why `m` can't move now, or what checking its target found. A branch must name a commit. */
async function checkMove(tx: Db, m: RefMove, current: string | null, pushed: PushedObjects | undefined): Promise<{ reason: string } | { checked: string[]; reached: ReadonlyMap<string, ObjectType> }> {
  if (!validRefName(m.name)) return { reason: "invalid ref name" };

  if (current !== m.expect) return { reason: "stale info (ref moved)" };

  if (m.to === null) return { checked: [], reached: new Map() };

  if (current === null) {
    // A ref can't sit where another ref's directory is, or under one: git keeps refs as files.
    // Lookups by the primary key: a ref at one of its directories, or one under its own name
    // (names under `x/` sort between `x/` and `x0`, since '0' is the byte after '/').
    const dirs = [...m.name.matchAll(/\//g)].slice(1).map((s) => m.name.slice(0, s.index));
    const clash = await tx.clashingRef(dirs, m.name);

    if (clash !== null) return { reason: `conflicts with ${clash}` };
  }

  const c = await checkConnected(tx, [{ oid: m.to, type: m.name.startsWith("refs/heads/") ? "commit" : null }], pushed);

  return c.ok ? { checked: c.checked, reached: c.reached } : { reason: c.reason };
}

/**
 * Applies `moves` in `tx`: each moves only if it is still at `expect` and its target's graph is
 * whole; the others are refused, each on its own. Deletions go first, so one call can replace a
 * ref with one under its name. A move that may leave history no ref reaches (a deletion, or a
 * target whose walk never met the old one) marks the repository as needing gc.
 */
export async function moveRefs(tx: Db, moves: RefMove[], pushed?: PushedObjects): Promise<RefResult[]> {
  const results = new Map<RefMove, RefResult>();
  let orphans = false;

  for (const m of [...moves.filter((x) => x.to === null), ...moves.filter((x) => x.to !== null)]) {
    const current = await tx.ref(m.name);
    const r = await checkMove(tx, m, current, pushed);

    if ("reason" in r) {
      results.set(m, { name: m.name, ok: false, reason: r.reason });
      continue;
    }

    await publish(tx, r.checked);
    pushed?.markChecked(r.checked);

    if (m.to === null) await tx.run("DELETE FROM refs WHERE name = ?", m.name);
    else await tx.run("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", m.name, m.to);

    if (current !== null && current !== m.to && !r.reached.has(current)) orphans = true;

    results.set(m, { name: m.name, ok: true, change: { name: m.name, from: current, to: m.to } });
  }

  if (orphans) await markGcNeeded(tx);

  return moves.map((m) => results.get(m) ?? { name: m.name, ok: false, reason: "not applied" });
}

/** The changes among `results`: refs that moved to somewhere new. */
export const changesOf = (results: RefResult[]): RefChange[] =>
  results.flatMap((r) => (r.ok && r.change.from !== r.change.to ? [r.change] : []));

/** git's "0000…" for a missing ref, as null. */
export const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);
