// Copying a repository page by page, over any transport: the source exports a page for a
// cursor, the copy imports it and says which cursor comes next.
//
// The first page captures the source's refs and pins them (pins.ts) as its export session, so the
// source's gc keeps what they reach while the pages follow. A cursor names its session; one that
// expired gets a fresh refs page, and the copy starts over (what it has stays). Each page lands in
// one transaction with its cursor and its runner's fence (lifecycle.ts). Last, the captured refs'
// graphs are checked (connected.ts) and taken out of quarantine a batch at a time, then the refs
// land a batch at a time.
import { KIND_DELTAS, KIND_OBJECTS, KIND_REFS, type Row, decodeCaptured, decodePage, decodeRows, encodeCaptured, encodePage, encodeRow } from "./copy-pages.js";
import { MOVE_ROWS, type Want, checkConnected, release } from "./connected.js";
import { hashObject } from "./format/objects.js";
import { decompress } from "./format/zlib.js";
import { checkFence } from "./lifecycle.js";
import { pin, renewPin } from "./pins.js";
import { type RefMove, moveRefs } from "./refs.js";
import { type Sql, chunks } from "./sql.js";
import { deleteMeta, getDeltas, getMany, getMeta, getRef, getRefs, needGc, putDelta, putStored, setMeta } from "./storage.js";

/** Where a copy is: "refs", then "objects:<session>:<after>", then "deltas:<session>:<after>". */
export type Cursor = string;

// A page is at most this many bytes, or one row and its framing when that row alone is larger:
// each page is one transaction on the copy, so this bounds it whatever the rows are.
export const PAGE_BYTES = 4 << 20;

// What a row adds to its compressed bytes in a page (copy-pages.ts): at most a delta row's head.
const ROW_FRAMING = 49;

const ROWS_PER_QUERY = 100;

type Table = "objects" | "deltas";

/** The oids of the next rows of `table` after `after`, as many as fit in PAGE_BYTES (at least one). */
async function pageOids(d: Sql, table: Table, after: string): Promise<string[]> {
  const picked: string[] = [];
  // The page's own head: its kind and its session.
  let size = 17;
  let last = after;

  for (;;) {
    const rows = await d.execute<{ oid: string; n: number }>(`SELECT oid, length(z) AS n FROM ${table} WHERE oid > ? ORDER BY oid LIMIT ?`, last, ROWS_PER_QUERY);

    for (const r of rows) {
      if (picked.length && size + r.n + ROW_FRAMING > PAGE_BYTES) return picked;

      picked.push(r.oid);
      size += r.n + ROW_FRAMING;
      last = r.oid;
    }

    if (rows.length < ROWS_PER_QUERY) return picked;
  }
}

async function pageRows(d: Sql, table: Table, after: string): Promise<Row[]> {
  const oids = await pageOids(d, table, after);
  const rows = table === "objects" ? await getMany(d, oids) : await getDeltas(d, oids);

  return oids.flatMap((oid): Row[] => {
    const r = rows.get(oid);

    return r ? [{ ...r, oid }] : [];
  });
}

/** Captures the refs and pins what they reach, as one session. */
async function refsPage(d: Sql): Promise<Buffer> {
  let refs: [string, string][] = [];

  const { id } = await pin(d, async (tx) => {
    refs = [...(await getRefs(tx))];

    return refs.map(([, oid]) => oid);
  });

  return encodePage(KIND_REFS, id, [encodeCaptured({ refs, defaultBranch: (await getMeta(d, "defaultBranch")) ?? "main" })]);
}

/** One page for `cursor`: the refs and a new session, or about PAGE_BYTES of rows. An empty page of rows ends its table. */
export async function exportPage(d: Sql, cursor: Cursor): Promise<Buffer> {
  if (cursor === "refs") return refsPage(d);

  const [table, session = "", after = ""] = cursor.split(":");

  if ((table !== "objects" && table !== "deltas") || !/^[0-9a-f]{32}$/.test(session)) throw new Error(`copy: bad cursor ${cursor}`);

  if (!(await renewPin(d, session))) return refsPage(d);

  const rows = await pageRows(d, table, after);

  return encodePage(table === "objects" ? KIND_OBJECTS : KIND_DELTAS, session, rows.flatMap(encodeRow));
}

/** True between a copy's first page and its last. */
export async function copyUnderWay(d: Sql): Promise<boolean> {
  return (await getMeta(d, "copy:source")) !== null && (await getMeta(d, "copiedFrom")) === null;
}

/** Starts a copy from `source` (the source's name for this host), or finds where one from it stopped; null when done. */
export async function copyCursor(d: Sql, source: string, fence: number): Promise<Cursor | null> {
  return d.transaction(async (tx) => {
    await checkFence(tx, fence);

    const recorded = (await getMeta(tx, "copiedFrom")) ?? (await getMeta(tx, "copy:source"));

    if (recorded !== null && recorded !== source) throw new Error(`this repository is a copy of ${recorded}, not of ${source}`);

    if (await getMeta(tx, "copiedFrom")) return null;

    const cursor = await getMeta(tx, "copy:cursor");

    if (cursor) return cursor;

    await setMeta(tx, "copy:source", source);

    return "refs";
  });
}

async function saveCursor(d: Sql, cursor: Cursor): Promise<Cursor> {
  await setMeta(d, "copy:cursor", cursor);

  return cursor;
}

/** An object row lands only under its own hash, as every other way in checks; a delta row is sent as it is, and git's index-pack checks what it makes. */
function checkRow(r: Row) {
  if (!("base" in r) && hashObject(r.type, decompress(r.z, r.size)) !== r.oid) throw new Error(`copy: a row claims to be ${r.oid}, which it isn't`);
}

/** Imports one page and returns the cursor of the next, or null when the copy is complete. */
export async function importPage(d: Sql, page: Buffer, fence: number): Promise<Cursor | null> {
  const { kind, session, body } = decodePage(page);
  const rows = kind === KIND_REFS ? [] : decodeRows(body);

  if (kind === KIND_REFS) decodeCaptured(body);

  for (const r of rows) checkRow(r);

  try {
    if (kind === KIND_DELTAS && rows.length === 0) return await land(d, fence);

    return await d.transaction(async (tx) => {
      await checkFence(tx, fence);

      if (kind === KIND_REFS) {
        await setMeta(tx, "copy:refs", body.toString("hex"));

        return saveCursor(tx, `objects:${session}:`);
      }

      const table = kind === KIND_OBJECTS ? "objects" : "deltas";

      if (rows.length === 0) return saveCursor(tx, `deltas:${session}:`);

      for (const r of rows) {
        if ("base" in r) await putDelta(tx, r.oid, r);
        else await putStored(tx, r, undefined);
      }

      return saveCursor(tx, `${table}:${session}:${rows.at(-1)?.oid ?? ""}`);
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

/**
 * The last page: the captured refs' graphs are checked in one walk, and what it found whole is
 * taken out of quarantine MOVE_ROWS at a time (a transaction for every object at once could pass
 * Rivet's limit). The walk goes on through objects already out of quarantine: after a crash
 * between two of those transactions, part of the graph is released and the rest isn't, and the
 * retry must find the rest. Then the refs land MOVE_ROWS a transaction (each one not yet where it
 * was captured), and last the copy is marked done. What the copy holds that they don't reach (the
 * source's dead objects) is left for gc. A gap (an export session that expired between pages)
 * lands no ref: CopyGap. Each step reads what is left from the database, so any can be repeated.
 */
async function land(d: Sql, fence: number): Promise<null> {
  const captured = decodeCaptured(Buffer.from((await getMeta(d, "copy:refs")) ?? "", "hex"));
  const roots = captured.refs.map(([name, oid]): Want => ({ oid, type: name.startsWith("refs/heads/") ? "commit" : null }));
  // What the source holds, which it checked: unbounded here (each special file parsed once, whatever the retries).
  const c = await checkConnected(d, roots, { budget: { special: Infinity, inflate: Infinity }, through: true });

  if (!c.ok) throw new CopyGap(c.reason);

  for (const part of chunks(c.checked, MOVE_ROWS)) {
    await d.transaction(async (tx) => {
      await checkFence(tx, fence);
      await release(tx, part);
    });
  }

  for (const part of chunks(captured.refs, MOVE_ROWS)) {
    await d.transaction(async (tx) => {
      await checkFence(tx, fence);

      const moves: RefMove[] = [];

      for (const [name, oid] of part) {
        const at = await getRef(tx, name);

        if (at !== oid) moves.push({ name, expect: at, to: oid });
      }

      for (const r of await moveRefs(tx, moves)) if (!r.ok) throw new CopyGap(`${r.name}: ${r.reason}`);
    });
  }

  return d.transaction(async (tx) => {
    await checkFence(tx, fence);
    await setMeta(tx, "defaultBranch", captured.defaultBranch);
    await setMeta(tx, "copiedFrom", (await getMeta(tx, "copy:source")) ?? "");

    for (const k of ["copy:refs", "copy:cursor", "copy:source"]) await deleteMeta(tx, k);

    if ((await tx.execute("SELECT 1 FROM quarantine LIMIT 1")).length) await needGc(tx);

    return null;
  });
}

class CopyGap extends Error {}
