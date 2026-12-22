import { MAX_REF_NAME_BYTES, READ_BATCH_IDS } from "./limits.js";
import { type PushedObjects, dropCopies, publish, publishPacks, storeOf } from "./connected.js";
import type { Tx } from "./db.js";
import { InputError, LimitError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import { type Checked, type Checks, type NewChecks, checks } from "./format/checked.js";
import { OID_HEX_BYTES, ZERO, isOid } from "./format/objects.js";
import { validRefName } from "./format/requests.js";
import { HEADS, forgetClean, markGcNeeded } from "./storage.js";

export const overBytes = (s: string, max: number) => s.length > max || Buffer.byteLength(s) > max;

export interface RefMove {
  name: string;
  expect: string | null;
  to: string | null;
}

export interface RefChange {
  name: string;
  from: string | null;
  to: string | null;
}

export type RefResult = { name: string; ok: true; change: RefChange } | { name: string; ok: false; reason: string };

const REF_UPDATE_FIXED_BYTES = 2 * OID_HEX_BYTES + "  ".length;

export function checkMoves(moves: RefMove[], maxBytes: number) {
  let n = 0;

  for (const m of moves) {
    for (const oid of [m.expect, m.to]) if (oid !== null && !isOid(oid)) throw new InputError(`not an object id: ${oid.slice(0, 100)}`);

    n += REF_UPDATE_FIXED_BYTES + (m.name.length > MAX_REF_NAME_BYTES ? MAX_REF_NAME_BYTES + 1 : Buffer.byteLength(m.name));

    if (n > maxBytes) throw new LimitError(`ref updates over ${maxBytes / 1024} KiB`);
  }
}

async function checkMove(tx: Tx, m: RefMove, current: string | null, pushed: PushedObjects | undefined, graph: Checks, unpublished: Map<string, number>): Promise<Checked> {
  if (current !== m.expect) return { ok: false, reason: "stale info (ref moved)" };

  if (m.to === null) return { ok: true, checked: [], parents: [], oldReached: false };

  if (current === null) {
    const dirs = [...m.name.matchAll(/\//g)].slice(1).map((s) => m.name.slice(0, s.index));
    const clash = await tx.clashingRef(dirs, m.name);

    if (clash !== null) return { ok: false, reason: `conflicts with ${clash}` };
  }

  return graph.check(storeOf(tx, pushed, unpublished), { oid: m.to, type: m.name.startsWith(HEADS) ? "commit" : null }, current);
}

export interface Observed {
  result: RefResult;
  current: string | null;
}

export type MoveCheck = { make: NewChecks } | { lent: Checks };

export interface MoveOptions {
  pushed?: PushedObjects | undefined;
  check?: MoveCheck;
  readInThisTransaction?: ReadonlyMap<string, string | null>;
}

function withCheck(check: MoveCheck, use: (graph: Checks) => Promise<void>): Promise<void> {
  if ("lent" in check) return use(check.lent);

  const graph = check.make();

  return withHandle(() => graph.close(), () => use(graph));
}

export async function moveRefs(tx: Tx, moves: RefMove[], options: MoveOptions = {}): Promise<RefResult[]> {
  return (await observedMoves(tx, moves, options)).map((o) => o.result);
}

export async function observedMoves(tx: Tx, moves: RefMove[], { pushed, check = { make: checks }, readInThisTransaction }: MoveOptions = {}): Promise<Observed[]> {
  const results: Observed[] = [];
  const checked = new Set<string>();
  const unpublished = new Map<string, number>();
  const left = new Set<string>();

  await withCheck(check, async (graph) => {
    const indexed = Array.from(moves.entries());

    for (const [index, m] of [...indexed.filter(([, x]) => x.to === null), ...indexed.filter(([, x]) => x.to !== null)]) {
      if (!validRefName(m.name, m.to === null)) {
        results[index] = { result: { name: m.name, ok: false, reason: "invalid ref name" }, current: null };
        continue;
      }

      const known = readInThisTransaction?.get(m.name);
      const current = known === undefined ? await tx.ref(m.name) : known;
      const r = await checkMove(tx, m, current, pushed, graph, unpublished);

      if (!r.ok) {
        results[index] = { result: { name: m.name, ok: false, reason: r.reason }, current };
        continue;
      }

      await publish(tx, r.checked, r.parents);

      for (const oid of r.checked) checked.add(oid);

      if (m.to === null) await tx.sql.write("deleteRef", m.name);
      else await tx.sql.write("setRef", m.name, m.to);

      if (current !== null && current !== m.to && !r.oldReached) left.add(current);

      results[index] = { result: { name: m.name, ok: true, change: { name: m.name, from: current, to: m.to } }, current };
    }
  });

  const livened = await publishPacks(tx, checked, pushed, unpublished);

  await dropCopies(tx, livened);

  if (await leftBehind(tx, [...left], results)) {
    await markGcNeeded(tx);
    await forgetClean(tx);
  }

  return results;
}

async function leftBehind(tx: Tx, tips: string[], results: Observed[]): Promise<boolean> {
  if (tips.length === 0) return false;

  if (tips.length > READ_BATCH_IDS) return true;

  const movedTo = results.flatMap(({ result }) => (result.ok && result.change.to !== null ? [result.change.name] : []));
  const reached = await tx.sql.fixed("tipsStillReached", tips, movedTo.slice(0, READ_BATCH_IDS));

  return reached.length < tips.length;
}

export const changesOf = (results: RefResult[]): RefChange[] =>
  results.flatMap((r) => (r.ok && r.change.from !== r.change.to ? [r.change] : []));

export const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);
