import { Db } from "./db.js";
import { ConflictError } from "./errors.js";
import { collectGarbage } from "./gc.js";
import { unmetered } from "./meter.js";
import { moveRefs } from "./refs.js";
import type { Log } from "./seams.js";
import type { Gate } from "./sql.js";
import { fullRef, readSettings, writeSettings } from "./storage.js";

export interface SealOptions {
  readOnly: boolean;
  defaultBranchOnly: boolean;
}

export async function seal(sql: Gate, opts: SealOptions, log: Log): Promise<void> {
  const d = new Db(sql, unmetered());
  const keep = fullRef((await readSettings(d)).defaultBranch);
  let dropped = false;

  await d.transaction((tx) => tx.sql.write(`INSERT INTO meta (k, v) SELECT 'forkedAt', coalesce(max(id), 0) FROM packs WHERE true
    ON CONFLICT(k) DO UPDATE SET v = excluded.v`));

  for await (const page of opts.defaultBranchOnly ? d.refPages() : []) {
    const drop = page.filter((r) => r.name !== keep).map((r) => ({ name: r.name, expect: r.oid, to: null }));
    const refused = (await d.transaction((tx) => moveRefs(tx, drop))).find((r) => !r.ok);

    if (refused) throw new ConflictError(refused.name, null, null);

    dropped ||= drop.length > 0;
  }

  if (dropped) await collectGarbage(sql, log);

  await d.transaction((tx) => writeSettings(tx, { readOnly: opts.readOnly }));
}
