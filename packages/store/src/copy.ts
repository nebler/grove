// Copying a repository page by page, over any transport: the source exports a page for a cursor
// (copy-export.ts), the copy imports it and says which cursor comes next.
//
// The refs pages come first, each kept in `captured` under its export session; then the objects
// and deltas. Each page lands in one transaction with its cursor and its runner's fence
// (lifecycle.ts). Last, the captured refs' graphs are checked (connected.ts) and taken out of
// quarantine a batch at a time, then the refs land a batch at a time.
import { type Budget, unboundedJob } from "./budget.js";
import { KIND_DELTAS, KIND_OBJECTS, KIND_REFS, type CapturedRefs, type Row, decodeCaptured, decodePage, decodeRows } from "./copy-pages.js";
import { MOVE_ROWS, type Want, checkConnected, release } from "./connected.js";
import type { Cursor } from "./copy-export.js";
import { hashObject } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import { checkFence } from "./lifecycle.js";
import { type RefMove, moveRefs } from "./refs.js";
import { type Sql, chunks } from "./sql.js";
import { deleteMeta, getMeta, getRef, needGc, putDelta, putStored, setMeta } from "./storage.js";

export { type Cursor, PAGE_BYTES, exportPage } from "./copy-export.js";

/** True between a copy's first page and its last. */
export async function copyUnderWay(d: Sql): Promise<boolean> {
  return (await getMeta(d, "copy:source")) !== null && (await getMeta(d, "copiedFrom")) === null;
}

/** Deletes what a finished copy captured, MOVE_ROWS a statement. */
async function dropCaptured(d: Sql) {
  for (let n = MOVE_ROWS; n === MOVE_ROWS;) {
    n = (await d.execute("DELETE FROM captured WHERE rowid IN (SELECT rowid FROM captured LIMIT ?) RETURNING 1", MOVE_ROWS)).length;
  }
}

/** Starts a copy from `source` (the source's name for this host), or finds where one from it stopped; null when done. */
export async function copyCursor(d: Sql, source: string, fence: number): Promise<Cursor | null> {
  const cursor = await d.transaction(async (tx) => {
    await checkFence(tx, fence);

    const recorded = (await getMeta(tx, "copiedFrom")) ?? (await getMeta(tx, "copy:source"));

    if (recorded !== null && recorded !== source) throw new Error(`this repository is a copy of ${recorded}, not of ${source}`);

    if (await getMeta(tx, "copiedFrom")) return null;

    const at = await getMeta(tx, "copy:cursor");

    if (at) return at;

    await setMeta(tx, "copy:source", source);

    return "refs";
  });

  // A copy that finished before a crash may have left some.
  if (cursor === null) await dropCaptured(d);

  return cursor;
}

async function saveCursor(d: Sql, cursor: Cursor): Promise<Cursor> {
  await setMeta(d, "copy:cursor", cursor);

  return cursor;
}

/** An object row lands only under its own hash, charged to the budget before it inflates; a delta row is sent as it is, and git's index-pack checks what it makes. */
function checkRow(r: Row, budget: Budget) {
  if ("base" in r) return;

  budget.charge("inflate", r.size);

  if (hashObject(r.type, decompress(r.z, r.size)) !== r.oid) throw new Error(`copy: a row claims to be ${r.oid}, which it isn't`);
}

/** Keeps a refs page's refs under its session; after the last, the objects come next. */
async function importRefs(tx: Sql, session: string, c: CapturedRefs): Promise<Cursor> {
  for (const part of chunks(c.refs, 300)) {
    await tx.execute(`INSERT OR REPLACE INTO captured (session, name, oid) VALUES ${part.map(() => "(?, ?, ?)").join(",")}`, ...part.flatMap(([name, oid]) => [session, name, oid]));
  }

  if (!c.last) return saveCursor(tx, `refs:${session}:${c.version}:${c.refs.at(-1)?.[0] ?? ""}`);

  await setMeta(tx, "copy:session", session);
  await setMeta(tx, "copy:defaultBranch", c.defaultBranch);

  return saveCursor(tx, `objects:${session}:`);
}

/**
 * Imports one page and returns the cursor of the next, or null when the copy is complete. The
 * page is charged to the budget's `body`, and each row's size checked against `maxSize` (the
 * copy's per-file limit) and charged before it is inflated.
 */
export async function importPage(d: Sql, page: Buffer, fence: number, maxSize: number, budget: Budget): Promise<Cursor | null> {
  budget.charge("body", page.length);

  const { kind, session, body } = decodePage(page);

  if (kind !== KIND_REFS && kind !== KIND_OBJECTS && kind !== KIND_DELTAS) throw new Error(`copy: bad page kind ${kind}`);

  const captured = kind === KIND_REFS ? decodeCaptured(body) : null;
  const rows = kind === KIND_REFS ? [] : decodeRows(body, maxSize);

  for (const r of rows) checkRow(r, budget);

  try {
    if (kind === KIND_DELTAS && rows.length === 0) return await land(d, session, fence);

    return await d.transaction(async (tx) => {
      await checkFence(tx, fence);

      if (captured) return importRefs(tx, session, captured);

      if (rows.length === 0) return saveCursor(tx, `deltas:${session}:`);

      for (const r of rows) {
        if ("base" in r) await putDelta(tx, r.oid, r);
        else await putStored(tx, r, undefined);
      }

      return saveCursor(tx, `${kind === KIND_OBJECTS ? "objects" : "deltas"}:${session}:${rows.at(-1)?.oid ?? ""}`);
    });
  } catch (e) {
    if (!(e instanceof CopyGap)) throw e;

    // No ref landed; the copy starts over from a new refs page.
    await d.transaction(async (tx) => {
      await checkFence(tx, fence);
      await saveCursor(tx, "refs");
    });
    throw new Error(`the copy is missing objects (${e.message}); it starts over`);
  }
}

/** The refs `session` captured after `after`, MOVE_ROWS at most. */
const capturedAfter = (d: Sql, session: string, after: string) =>
  d.execute<{ name: string; oid: string }>("SELECT name, oid FROM captured WHERE session = ? AND name > ? ORDER BY name LIMIT ?", session, after, MOVE_ROWS);

/**
 * The last page: the captured refs' graphs are checked in one walk, and what it found whole is
 * released MOVE_ROWS a transaction (one for everything could pass Rivet's limit). The walk goes
 * on through objects already out of quarantine (`through`): a crash between those transactions
 * leaves part of the graph released, and the retry must find the rest. Then the refs land
 * MOVE_ROWS a transaction, and last the copy is marked done. What the copy holds that they don't
 * reach (the source's dead objects) is left for gc. A gap (an export session that expired
 * between pages) lands no ref: CopyGap. Each step reads what is left, so any can be repeated.
 */
async function land(d: Sql, session: string, fence: number): Promise<null> {
  const defaultBranch = await getMeta(d, "copy:defaultBranch");

  if ((await getMeta(d, "copy:session")) !== session || defaultBranch === null) throw new CopyGap(`no refs captured for session ${session}`);

  const roots: Want[] = [];

  for (let page = await capturedAfter(d, session, ""); page.length; page = await capturedAfter(d, session, page.at(-1)?.name ?? "")) {
    for (const r of page) roots.push({ oid: r.oid, type: r.name.startsWith("refs/heads/") ? "commit" : null });
  }

  // What the source holds, which it checked: a job over the whole copy (each special file parsed once, whatever the retries).
  const budget = unboundedJob();
  const c = await checkConnected(d, roots, { budget, through: true });

  if (!c.ok) throw new CopyGap(c.reason);

  for (const part of chunks(c.checked, MOVE_ROWS)) {
    await d.transaction(async (tx) => {
      await checkFence(tx, fence);
      await release(tx, part);
    });
  }

  for (let from = ""; ;) {
    const page = await d.transaction(async (tx) => {
      await checkFence(tx, fence);

      const refs = await capturedAfter(tx, session, from);
      const moves: RefMove[] = [];

      for (const { name, oid } of refs) {
        const at = await getRef(tx, name);

        if (at !== oid) moves.push({ name, expect: at, to: oid });
      }

      for (const r of await moveRefs(tx, moves, budget)) if (!r.ok) throw new CopyGap(`${r.name}: ${r.reason}`);

      return refs;
    });

    if (page.length < MOVE_ROWS) break;

    from = page.at(-1)?.name ?? "";
  }

  await d.transaction(async (tx) => {
    await checkFence(tx, fence);
    await setMeta(tx, "defaultBranch", defaultBranch);
    await setMeta(tx, "copiedFrom", (await getMeta(tx, "copy:source")) ?? "");

    for (const k of ["copy:session", "copy:defaultBranch", "copy:cursor", "copy:source"]) await deleteMeta(tx, k);

    if ((await tx.execute("SELECT 1 FROM quarantine LIMIT 1")).length) await needGc(tx);
  });
  await dropCaptured(d);

  return null;
}

class CopyGap extends Error {}
