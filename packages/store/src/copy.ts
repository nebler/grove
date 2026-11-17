// Copying a repository page by page, over any transport: the source exports a page for a
// cursor, the copy imports it and says which cursor comes next.
//
// The first page captures the source's refs and pins them (pins.ts) as its export session: until
// it expires (renewed by every page), the source's gc keeps what the captured refs reach, so
// the pages that follow can't miss an object those refs need. A cursor names its session; one that
// expired gets a fresh refs page, and the copy starts over (what it already has stays). The
// refs land last, in one transaction, and only on objects the copy has (connected.ts).
// Every page is imported in one transaction with its cursor, so a copy resumes where it stopped,
// and with its runner's fence checked (lifecycle.ts), so a runner a retry overtook writes nothing.
import { KIND_DELTAS, KIND_OBJECTS, KIND_REFS, type Row, decodeCaptured, decodePage, decodeRows, encodeCaptured, encodePage, encodeRow } from "./copy-pages.js";
import { checkFence } from "./lifecycle.js";
import { pin, renewPin } from "./pins.js";
import { moveRefs } from "./refs.js";
import type { Sql } from "./sql.js";
import { deleteMeta, getDeltas, getMany, getMeta, getRefs, putDelta, putStored, setMeta } from "./storage.js";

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

/** Imports one page and returns the cursor of the next, or null when the copy is complete. */
export async function importPage(d: Sql, page: Buffer, fence: number): Promise<Cursor | null> {
  const { kind, session, body } = decodePage(page);
  const rows = kind === KIND_REFS ? [] : decodeRows(body);

  if (kind === KIND_REFS) decodeCaptured(body);

  try {
    return await d.transaction(async (tx) => {
      await checkFence(tx, fence);

      if (kind === KIND_REFS) {
        await setMeta(tx, "copy:refs", body.toString("hex"));

        return saveCursor(tx, `objects:${session}:`);
      }

      const table = kind === KIND_OBJECTS ? "objects" : "deltas";

      if (rows.length === 0 && table === "objects") return saveCursor(tx, `deltas:${session}:`);

      if (rows.length === 0) return finish(tx);

      for (const r of rows) {
        if ("base" in r) await putDelta(tx, r.oid, r);
        else await putStored(tx, r, undefined);
      }

      return saveCursor(tx, `${table}:${session}:${rows.at(-1)?.oid ?? ""}`);
    });
  } catch (e) {
    if (!(e instanceof CopyGap)) throw e;

    // The gap's transaction landed nothing; the copy starts over from a new refs page.
    await d.transaction(async (tx) => {
      await checkFence(tx, fence);
      await saveCursor(tx, "refs");
    });
    throw new Error(`the copy is missing objects (${e.message}); it starts over`);
  }
}

/**
 * The captured refs land, each only on a whole graph, and the copy is marked done, in the last
 * page's transaction. A graph with a gap (an export session that expired between pages) lands
 * nothing: CopyGap rolls the transaction back.
 */
async function finish(tx: Sql): Promise<null> {
  const captured = decodeCaptured(Buffer.from((await getMeta(tx, "copy:refs")) ?? "", "hex"));
  const results = await moveRefs(tx, captured.refs.map(([name, oid]) => ({ name, expect: null, to: oid })));

  for (const r of results) if (!r.ok) throw new CopyGap(`${r.name}: ${r.reason}`);

  await setMeta(tx, "defaultBranch", captured.defaultBranch);
  await setMeta(tx, "copiedFrom", (await getMeta(tx, "copy:source")) ?? "");

  for (const k of ["copy:refs", "copy:cursor", "copy:source"]) await deleteMeta(tx, k);

  return null;
}

class CopyGap extends Error {}
