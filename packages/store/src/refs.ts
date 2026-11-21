// Ref moves. Every move is compare-and-set, all the moves of one call run in one transaction, and
// a move lands only on a whole graph (format/checked.ts; connected.ts reads and keeps what it needs).
import { MAX_REF_NAME_BYTES } from "./limits.js";
import { type PushedObjects, publish, storeOf } from "./connected.js";
import type { Db } from "./db.js";
import { InputError, LimitError } from "./errors.js";
import { type Checked, type Checks, type NewChecks, checks } from "./format/checked.js";
import { ZERO } from "./format/objects.js";
import { validRefName } from "./format/requests.js";
import { markGcNeeded } from "./storage.js";

// git keeps a ref as a file, so its name is at most Linux's PATH_MAX. This also bounds the
// lookups that check a new ref's place (one a directory).

/** Whether `s` is over `max` bytes as UTF-8. A string of more than `max` characters is, without being scanned. */
export const overBytes = (s: string, max: number) => s.length > max || Buffer.byteLength(s) > max;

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

const OID = /^[0-9a-f]{40}$/;

export const isOid = (s: string) => s.length === 40 && OID.test(s);

/**
 * Refuses moves no push could carry, before any is looked at: an id that isn't one, or more than
 * `maxBytes` in all of git's ref update lines (`old new name`: 82 bytes and the name). A name over
 * MAX_REF_NAME_BYTES counts as MAX_REF_NAME_BYTES + 1 bytes without being scanned; `moveRefs` refuses it.
 */
export function checkMoves(moves: RefMove[], maxBytes: number) {
  let n = 0;

  for (const m of moves) {
    for (const oid of [m.expect, m.to]) if (oid !== null && !isOid(oid)) throw new InputError(`not an object id: ${oid.slice(0, 100)}`);

    n += 82 + (m.name.length > MAX_REF_NAME_BYTES ? MAX_REF_NAME_BYTES + 1 : Buffer.byteLength(m.name));

    if (n > maxBytes) throw new LimitError(`ref updates over ${maxBytes / 1024} KiB`);
  }
}

/** Why `m` can't move now, or what checking its target found. A branch must name a commit. */
async function checkMove(tx: Db, m: RefMove, current: string | null, pushed: PushedObjects | undefined, graph: Checks): Promise<Checked> {
  if (!validRefName(m.name, m.to === null)) return { ok: false, reason: "invalid ref name" };

  if (current !== m.expect) return { ok: false, reason: "stale info (ref moved)" };

  if (m.to === null) return { ok: true, checked: [], parents: [], oldReached: false };

  if (current === null) {
    // git keeps refs as files: a new ref can't be where another ref's directory is, or under another ref.
    const dirs = [...m.name.matchAll(/\//g)].slice(1).map((s) => m.name.slice(0, s.index));
    const clash = await tx.clashingRef(dirs, m.name);

    if (clash !== null) return { ok: false, reason: `conflicts with ${clash}` };
  }

  return graph.check(storeOf(tx, pushed), { oid: m.to, type: m.name.startsWith("refs/heads/") ? "commit" : null }, current);
}

/**
 * Applies `moves` in `tx`. Each moves only if it is still at `expect` and its target's graph is
 * whole; the others are refused, each on its own. Deletions go first, so one call can replace a
 * ref with one under its name. A move that may leave history no ref reaches (a deletion, or a
 * target whose walk never met the old one) marks the repository as needing gc.
 * The moves' checks share one graph, so each object is walked once (format/checked.ts), and are
 * closed when the call ends, however it ends.
 */
export async function moveRefs(tx: Db, moves: RefMove[], pushed?: PushedObjects, newChecks: NewChecks = checks): Promise<RefResult[]> {
  const results = new Map<RefMove, RefResult>();
  const graph = newChecks();
  let orphans = false;

  try {
    for (const m of [...moves.filter((x) => x.to === null), ...moves.filter((x) => x.to !== null)]) {
      const current = await tx.ref(m.name);
      const r = await checkMove(tx, m, current, pushed, graph);

      if (!r.ok) {
        results.set(m, { name: m.name, ok: false, reason: r.reason });
        continue;
      }

      await publish(tx, r.checked, r.parents);

      if (m.to === null) await tx.run("DELETE FROM refs WHERE name = ?", m.name);
      else await tx.run("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", m.name, m.to);

      if (current !== null && current !== m.to && !r.oldReached) orphans = true;

      results.set(m, { name: m.name, ok: true, change: { name: m.name, from: current, to: m.to } });
    }
  } catch (e) {
    // The call fails, and its transaction is rolled back: the checks are freed, and the error stands.
    try {
      graph.close();
    } catch {
      // The first error stands.
    }

    throw e;
  }

  // A check that cannot be closed fails the call: its transaction is rolled back, and no ref moves.
  graph.close();

  if (orphans) await markGcNeeded(tx);

  return moves.map((m) => results.get(m) ?? { name: m.name, ok: false, reason: "not applied" });
}

/** The changes among `results`: refs that moved to somewhere new. */
export const changesOf = (results: RefResult[]): RefChange[] =>
  results.flatMap((r) => (r.ok && r.change.from !== r.change.to ? [r.change] : []));

/** git's "0000…" for a missing ref, as null. */
export const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);
