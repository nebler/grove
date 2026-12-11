import { Db } from "./db.js";
import { ConflictError } from "./errors.js";
import { collectGarbage } from "./gc.js";
import { unmetered } from "./meter.js";
import { moveRefs } from "./refs.js";
import type { Log } from "./seams.js";
import type { Gate } from "./sql.js";
import { headOf, readSettings, writeSettings } from "./storage.js";

export interface SealOptions {
  readOnly: boolean;
  defaultBranchOnly: boolean;
}

export async function seal(sql: Gate, opts: SealOptions, log: Log): Promise<void> {
  const d = new Db(sql, unmetered());
  const keep = headOf((await readSettings(d)).defaultBranch).ref;
  let dropped = false;

  await d.transaction((tx) => tx.sql.write("forkedAt"));

  for await (const page of opts.defaultBranchOnly ? d.refPages() : []) {
    const drop = page.filter((r) => r.name !== keep).map((r) => ({ name: r.name, expect: r.oid, to: null }));
    const refused = (await d.transaction((tx) => moveRefs(tx, drop))).find((r) => !r.ok);

    if (refused) throw new ConflictError(refused.name, null, null);

    dropped ||= drop.length > 0;
  }

  if (dropped) await collectGarbage(sql, log);

  await d.transaction((tx) => writeSettings(tx, { readOnly: opts.readOnly }));
}
