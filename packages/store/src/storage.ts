import { OBJECT_INSERT_ROWS, PUSH_BATCH_BYTES, READ_BATCH_IDS } from "./limits.js";
import { type Body, type Db, type NewObject, ROOT_COMMIT_PARENT, type Tx, type WalkBody, insertParentRows } from "./db.js";
import { InputError } from "./errors.js";
import type { ObjectType } from "./format/objects.js";
import type { StoredObject } from "./format/pack.js";
import { commitParents, hashObject } from "./format/addon.js";
import { compress } from "./format/zlib.js";
import { META, type MetaKey, SCHEMA_STATEMENTS, TABLES } from "./statements.js";
import type { PushedObjects } from "./connected.js";

export async function migrate(d: Db) {
  const marks = await d.sql.fixed("schemaMarks");

  if (marks.map((m) => m.name).join() === "located_thinned,whole_bases") return;

  for (const statement of SCHEMA_STATEMENTS) await d.sql.write(statement);

  await d.sql.write("markEmptiedFromFence");

  for (const drop of ["dropExports", "dropPinned", "dropCaptured"] as const) await d.sql.write(drop);

  await indexParents(d);
  await d.sql.write("forgetOldMeta");
  await d.sql.write("thinnedTable");
  await d.sql.write("thinnedOlderPacks");
  await d.sql.write("thinnedTrigger");
}

async function indexParents(d: Db) {
  if (!(await d.hasTrigger("quarantine_new"))) return;

  for await (const { oid, data } of d.commitsAfter("")) {
    let parents: string[];

    try {
      parents = commitParents(data);
    } catch (e) {
      if (e instanceof InputError) continue;

      throw e;
    }

    if (parents.length === 0) await insertParentRows(d.sql, [[oid, ROOT_COMMIT_PARENT]]);

    for (let start = 0; start < parents.length; start += READ_BATCH_IDS) {
      await insertParentRows(d.sql, parents.slice(start, start + READ_BATCH_IDS).map((parent): [string, string] => [oid, parent]));
    }
  }

  await d.sql.write("dropQuarantineTrigger");
}

export type ObjectRow = { oid: string; type: ObjectType; size: number; compressedHex: string };

export const storedObject = (r: ObjectRow): StoredObject => ({ oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.compressedHex, "hex") });

export class ObjectBatch {
  readonly #tx: Tx;
  readonly #staged: PushedObjects | undefined;
  readonly #storedAlready: ReadonlySet<string>;
  #rows: NewObject[] = [];
  #bytes = 0;

  constructor(tx: Tx, staged?: PushedObjects, storedAlready: ReadonlySet<string> = new Set()) {
    this.#tx = tx;
    this.#staged = staged;
    this.#storedAlready = storedAlready;
  }

  async put(type: ObjectType, data: Uint8Array, expected?: string): Promise<string> {
    const oid = hashObject(type, data);
    const z = compress(data);

    if (expected !== undefined && oid !== expected) throw new InputError(`a ${type}'s bytes changed while it was committed: the commit is refused`);

    if (!this.#storedAlready.has(oid)) this.#staged?.add(oid, type, Buffer.from(data.buffer, data.byteOffset, data.byteLength));

    if (this.#rows.length === OBJECT_INSERT_ROWS || (this.#rows.length && this.#bytes + z.length > PUSH_BATCH_BYTES)) await this.flush();

    this.#rows.push({ o: { oid, type, size: data.length, z } });
    this.#bytes += z.length;

    if (this.#bytes >= PUSH_BATCH_BYTES) await this.flush();

    return oid;
  }

  async flush(): Promise<void> {
    const rows = this.#rows;

    this.#rows = [];
    this.#bytes = 0;

    if (rows.length) await this.#tx.putObjects(rows);
  }
}

export function walkBody(object: Body): WalkBody {
  if (object.type === "blob") throw new Error(`the walk did not ask for blob body ${object.oid}`);

  return { oid: object.oid, type: object.type, data: object.data };
}

export async function setMeta(d: Tx, k: MetaKey, v: string) {
  await d.sql.write("setMeta", k, v);
}

export async function deleteMeta(d: Tx, k: MetaKey) {
  await d.sql.write("deleteMeta", k);
}

export async function markGcNeeded(d: Tx) {
  await setMeta(d, META.gcNeeded, "1");
}

export async function forgetClean(d: Tx) {
  await deleteMeta(d, META.clean);
}

export async function settleClean(d: Tx, orphaned: boolean, livened: Iterable<number>) {
  const packs = [...livened];

  if (orphaned || packs.length) await d.sql.write("settleClean", orphaned, packs);
}

export async function markCleanIfSo(d: Tx) {
  const [found] = await d.sql.fixed("dirty");

  if (found && !found.dirty) await setMeta(d, META.clean, "1");
}

export const HEADS = "refs/heads/";

export const fullRef = (b: string) => (b.startsWith("refs/") ? b : `${HEADS}${b}`);

export interface Head {
  ref: string;
  isBranch: boolean;
}

export function headOf(defaultBranch: string): Head {
  const ref = fullRef(defaultBranch);

  return { ref, isBranch: ref.startsWith(HEADS) };
}

export interface Metrics {
  objects: number;
  bytes: number;
  storedBytes: number;
}

export async function metricsOf(d: Db): Promise<Metrics> {
  const [n] = await d.sql.fixed("looseMetrics");
  const [packed] = await d.sql.fixed("packedMetrics");
  const [packs] = await d.sql.fixed("packBytes");
  const [bases] = await d.sql.fixed("wholeBaseBytes");

  return {
    objects: (n?.n ?? 0) + (packed?.n ?? 0),
    bytes: (n?.size ?? 0) + (packed?.size ?? 0),
    storedBytes: (n?.stored ?? 0) + (packs?.bytes ?? 0) + (bases?.bytes ?? 0),
  };
}

export async function clearAll(d: Db, after: (tx: Tx) => Promise<void>) {
  await d.transaction(async (tx) => {
    for (const table of TABLES) await tx.sql.write(`clear_${table}`);

    await after(tx);
  });
}

export interface Settings {
  defaultBranch: string;
  readOnly: boolean;
}

const READ_ONLY = "1";

const storedReadOnly = (readOnly: boolean) => (readOnly ? READ_ONLY : "0");

const defaultBranchOf = (stored: string | null | undefined) => stored ?? "main";

const settingsOf = (defaultBranch: string | null | undefined, readOnly: string | null | undefined): Settings => ({
  defaultBranch: defaultBranchOf(defaultBranch),
  readOnly: readOnly === READ_ONLY,
});

export async function initSettings(d: Db, s: Settings) {
  await d.sql.write("initMeta", META.defaultBranch, s.defaultBranch);
  await d.sql.write("initMeta", META.readOnly, storedReadOnly(s.readOnly));
  await d.sql.write("markCleanIfEmpty");
}

export async function readSettings(d: Db): Promise<Settings> {
  return (await readWritable(d)).settings;
}

export async function readHead(d: Db): Promise<Head> {
  return headOf(defaultBranchOf(await d.meta(META.defaultBranch)));
}

export async function readWritable(d: Db): Promise<{ deleted: boolean; settings: Settings }> {
  const rows = new Map((await d.sql.fixed("writable")).map((r) => [r.k, r.v]));

  return { deleted: rows.has(META.emptied), settings: settingsOf(rows.get(META.defaultBranch), rows.get(META.readOnly)) };
}

export async function writeSettings(d: Tx, s: Partial<Settings>) {
  if (s.defaultBranch !== undefined) await setMeta(d, META.defaultBranch, s.defaultBranch);

  if (s.readOnly !== undefined) await setMeta(d, META.readOnly, storedReadOnly(s.readOnly));
}
