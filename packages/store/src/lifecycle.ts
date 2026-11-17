// The writes that make a repository (a copy's pages, a fork's settings), fenced. A runner can be
// overtaken by a retry and wake up later, so each such write carries its runner's fence, a
// number larger for each runner, and lands only if no larger one has: a fencing token. `seal`,
// the last, retires its fence too.
import { ConflictError, FencedError } from "./errors.js";
import { collectGarbage } from "./gc.js";
import { moveRefs } from "./refs.js";
import type { Log } from "./seams.js";
import type { Sql } from "./sql.js";
import { deleteMeta, fullRef, getMeta, getRefs, needGc, readSettings, setMeta, writeSettings } from "./storage.js";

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
  /** Keep only the default branch: what only the other refs reached is deleted. */
  defaultBranchOnly: boolean;
}

/**
 * The last writes of making a repository, each fenced: the refs it drops and the source's pins
 * gone (a fork's readers are the source's), then, if it dropped any, a gc of what only they
 * reached, then its settings and its fence retired. Nothing reads or writes a
 * repository being made, so the dropped history is gone before anyone can name it. Each step is
 * safe to repeat, by this runner or a later one.
 */
export async function seal(d: Sql, opts: SealOptions, fence: number, log: Log): Promise<void> {
  const keep = fullRef((await readSettings(d)).defaultBranch);

  await d.transaction(async (tx) => {
    await checkFence(tx, fence);
    await tx.execute("DELETE FROM exports");

    if (opts.defaultBranchOnly) {
      const drop = [...(await getRefs(tx))].flatMap(([name, oid]) => (name === keep ? [] : [{ name, expect: oid, to: null }]));
      const refused = (await moveRefs(tx, drop)).find((r) => !r.ok);

      if (refused) throw new ConflictError(refused.name, null, null);

      // On disk, so a retry after a crash still collects what the dropped refs reached.
      if (drop.length) await setMeta(tx, "sealGc", "1");
    }

    // A copy, or a fork of a repository with a push under way, holds objects no ref reaches.
    if ((await tx.execute("SELECT 1 FROM quarantine LIMIT 1")).length) await needGc(tx);
  });

  if ((await getMeta(d, "sealGc")) !== null) {
    await collectGarbage(d, {
      log,
      busy: async (tx) => {
        await checkFence(tx, fence);

        return null;
      },
    });
  }

  await d.transaction(async (tx) => {
    await checkFence(tx, fence);
    await writeSettings(tx, { readOnly: opts.readOnly });
    await deleteMeta(tx, "lastPushAt");
    await deleteMeta(tx, "sealGc");
    await setMeta(tx, "sealed", "1");
  });
}
