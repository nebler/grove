// A new repository's last write, a fork's or a clone's: its settings, and only its default branch
// if asked. Nothing reads a repository being made, so the history of the dropped branches is gone
// before anyone can name it. A seal that fails fails the make, whose repository is then destroyed.
import { Db } from "./db.js";
import { ConflictError } from "./errors.js";
import { collectGarbage } from "./gc.js";
import { unmetered } from "./meter.js";
import { moveRefs } from "./refs.js";
import type { Log } from "./seams.js";
import type { Sql } from "./sql.js";
import { deleteMeta, fullRef, readSettings, writeSettings } from "./storage.js";

export interface SealOptions {
  readOnly: boolean;
  /** Keep only the default branch: what only the other refs reached is deleted. */
  defaultBranchOnly: boolean;
}

/**
 * Drops the refs not kept, a page a transaction (within Rivet's limit on one), collects what only
 * they reached, then writes the settings. The caller holds the lock alone.
 */
export async function seal(sql: Sql, opts: SealOptions, log: Log): Promise<void> {
  const d = new Db(sql, unmetered());
  const keep = fullRef((await readSettings(d)).defaultBranch);
  let dropped = false;

  for await (const page of opts.defaultBranchOnly ? d.refPages() : []) {
    const drop = page.filter((r) => r.name !== keep).map((r) => ({ name: r.name, expect: r.oid, to: null }));
    const refused = (await d.transaction((tx) => moveRefs(tx, drop))).find((r) => !r.ok);

    if (refused) throw new ConflictError(refused.name, null, null);

    dropped ||= drop.length > 0;
  }

  if (dropped) await collectGarbage(sql, log);

  await d.transaction(async (tx) => {
    await writeSettings(tx, { readOnly: opts.readOnly });
    await deleteMeta(tx, "lastPushAt");
  });
}
