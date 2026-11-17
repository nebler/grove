// A new repository's last write (a fork's, or a clone's): its settings, and only its default
// branch if asked. Nothing reads a repository being made, so the dropped history is gone before
// anyone can name it. A seal that fails fails the make, whose incarnation is then destroyed: it
// is never resumed.
import { unboundedJob } from "./budget.js";
import { ConflictError } from "./errors.js";
import { MOVE_ROWS } from "./connected.js";
import { collectGarbage } from "./gc.js";
import { moveRefs } from "./refs.js";
import type { Log } from "./seams.js";
import type { Sql } from "./sql.js";
import { deleteMeta, fullRef, readSettings, writeSettings } from "./storage.js";

export interface SealOptions {
  readOnly: boolean;
  /** Keep only the default branch: what only the other refs reached is deleted. */
  defaultBranchOnly: boolean;
}

/** Drops the refs not kept, MOVE_ROWS a transaction (Rivet's limit on one), collects what only they reached, then writes the settings. The caller holds the lock alone. */
export async function seal(d: Sql, opts: SealOptions, log: Log): Promise<void> {
  const keep = fullRef((await readSettings(d)).defaultBranch);
  let dropped = false;

  /** Drops up to MOVE_ROWS of the refs not kept; false once none is left. */
  const dropSome = () => d.transaction(async (tx) => {
    const left = opts.defaultBranchOnly ? await tx.execute<{ name: string; oid: string }>("SELECT name, oid FROM refs WHERE name <> ? LIMIT ?", keep, MOVE_ROWS) : [];

    if (!left.length) return false;

    const refused = (await moveRefs(tx, left.map((r) => ({ name: r.name, expect: r.oid, to: null })), unboundedJob())).find((r) => !r.ok);

    if (refused) throw new ConflictError(refused.name, null, null);

    return true;
  });

  while (await dropSome()) dropped = true;

  if (dropped) await collectGarbage(d, log);

  await d.transaction(async (tx) => {
    await writeSettings(tx, { readOnly: opts.readOnly });
    await deleteMeta(tx, "lastPushAt");
  });
}
