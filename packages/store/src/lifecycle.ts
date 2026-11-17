// The writes that make a repository (a copy's pages, a fork's settings), fenced. Making one is an
// operation whose runner can be overtaken: its lease lapses, a retry takes over, and the old
// runner, paused somewhere, wakes up. So every such write carries its runner's fence, a number
// the namespace makes larger for each runner, and lands only if no larger one has, checked in the
// write's own transaction: a classic fencing token. `seal`, the last, also retires its fence, so
// no write of that runner lands after the repository is ready either.
import { release } from "./connected.js";
import { ConflictError, FencedError } from "./errors.js";
import { reachable } from "./gc.js";
import { moveRefs } from "./refs.js";
import type { Sql } from "./sql.js";
import { deleteMeta, fullRef, generation, getMeta, getRefs, needGc, readSettings, setMeta, writeSettings } from "./storage.js";

/** Refuses a write whose fence is older than the last that landed, or as old as one that sealed. */
export async function checkFence(tx: Sql, fence: number): Promise<void> {
  const current = Number((await getMeta(tx, "fence")) ?? 0);

  if (fence < current || (fence === current && (await getMeta(tx, "sealed")) !== null)) throw new FencedError(fence, current);

  if (fence > current) {
    await setMeta(tx, "fence", String(fence));
    await deleteMeta(tx, "sealed");
  }
}

/** Refuses every lifecycle write from now on: for a repository emptied in place (`clear`). */
export async function retireFences(tx: Sql): Promise<void> {
  await setMeta(tx, "fence", String(Number.MAX_SAFE_INTEGER));
  await setMeta(tx, "sealed", "1");
}

/** What making a repository leaves it with. */
export interface SealOptions {
  readOnly: boolean;
  /** Keep only the default branch: what only the other refs reach goes back into quarantine, unreadable, for gc. */
  defaultBranchOnly: boolean;
}

/**
 * The last write of making a repository: its settings, the refs it keeps, and its fence retired.
 * With `defaultBranchOnly`, what the default branch reaches is walked first (as gc marks), so
 * only what the dropped refs alone reached is set aside, and the kept branch stays readable by
 * id. Safe to repeat by a later runner.
 */
export async function seal(d: Sql, opts: SealOptions, fence: number): Promise<void> {
  const keep = fullRef((await readSettings(d)).defaultBranch);
  const refs = await getRefs(d);
  const drop = opts.defaultBranchOnly ? [...refs].flatMap(([name, oid]) => (name === keep ? [] : [{ name, expect: oid, to: null }])) : [];
  const gen = await generation(d);
  const tip = refs.get(keep);
  const live = drop.length ? await reachable(d, tip === undefined ? [] : [tip]) : new Set<string>();

  await d.transaction(async (tx) => {
    await checkFence(tx, fence);

    if (drop.length) {
      // Nothing else writes a repository being made; a move since the walk is a retry's to redo.
      if ((await generation(tx)) !== gen) throw new ConflictError(keep, tip ?? null, null);

      await tx.execute("INSERT OR IGNORE INTO quarantine (oid) SELECT oid FROM objects");
      await release(tx, [...live]);

      const refused = (await moveRefs(tx, drop)).find((r) => !r.ok);

      if (refused) throw new ConflictError(refused.name, null, null);

      await needGc(tx);
    }

    await writeSettings(tx, { readOnly: opts.readOnly });
    await deleteMeta(tx, "lastPushAt");
    await setMeta(tx, "sealed", "1");
  });
}
