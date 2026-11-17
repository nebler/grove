// The writes that make a repository (a copy's pages, a fork's settings), fenced. A runner can be
// overtaken by a retry and wake up later, so each such write carries its runner's fence, a
// number larger for each runner, and lands only if no larger one has: a fencing token. `seal`,
// the last, retires its fence too.
import { unboundedJob } from "./budget.js";
import { ConflictError, FencedError } from "./errors.js";
import { MOVE_ROWS } from "./connected.js";
import { collectGarbage } from "./gc.js";
import { moveRefs } from "./refs.js";
import type { Log } from "./seams.js";
import type { Sql } from "./sql.js";
import { deleteMeta, fullRef, getMeta, readSettings, setMeta, writeSettings } from "./storage.js";

/** Refuses a write whose fence is older than the last that landed, or as old as one that sealed. */
export async function checkFence(tx: Sql, fence: number): Promise<void> {
  // NaN fails every comparison below, so it would pass unrecorded.
  if (!Number.isSafeInteger(fence) || fence < 1) throw new Error(`not a fence: ${fence}`);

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
  /** Keep only the default branch: what only the other refs reached is deleted. */
  defaultBranchOnly: boolean;
}

/**
 * The last writes of making a repository, each fenced and safe to repeat: the refs it drops
 * (MOVE_ROWS a transaction), a gc of what only they reached, then its settings, its fence
 * retired. Nothing reads a repository being made, so the dropped history is gone before anyone
 * can name it. The caller holds the lock alone (Repository.seal), so once the fence passed in the
 * last drop, no other runner writes until the gc is over.
 */
export async function seal(d: Sql, opts: SealOptions, fence: number, log: Log): Promise<void> {
  const keep = fullRef((await readSettings(d)).defaultBranch);

  /** Drops up to MOVE_ROWS of the refs not kept; false once none is left. */
  const dropSome = () => d.transaction(async (tx) => {
    await checkFence(tx, fence);

    const left = opts.defaultBranchOnly ? await tx.execute<{ name: string; oid: string }>("SELECT name, oid FROM refs WHERE name <> ? LIMIT ?", keep, MOVE_ROWS) : [];

    if (!left.length) return false;

    const refused = (await moveRefs(tx, left.map((r) => ({ name: r.name, expect: r.oid, to: null })), unboundedJob())).find((r) => !r.ok);

    if (refused) throw new ConflictError(refused.name, null, null);

    // On disk, so a retry after a crash still collects what the dropped refs reached.
    await setMeta(tx, "sealGc", "1");

    return true;
  });

  while (await dropSome());

  if ((await getMeta(d, "sealGc")) !== null) {
    await collectGarbage(d, log);
  }

  await d.transaction(async (tx) => {
    await checkFence(tx, fence);
    await writeSettings(tx, { readOnly: opts.readOnly });
    await deleteMeta(tx, "lastPushAt");
    await deleteMeta(tx, "sealGc");
    await setMeta(tx, "sealed", "1");
  });
}
