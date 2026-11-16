// Copying a repository page by page, over any transport: the source exports a page for a
// cursor, the copy imports it and says which cursor comes next.
//
// The first page captures the source's refs and opens an export session: until it expires
// (renewed by every page), the source's gc keeps what the captured refs reach, so the pages
// that follow can't miss an object those refs need. A cursor names its session; one that
// expired gets a fresh refs page, and the copy starts over (what it already has stays). The
// refs land last, in one transaction, and only on objects the copy has (connected.ts).
// Every page is imported in one transaction with its cursor, so a copy resumes where it stopped.
import { randomBytes } from "node:crypto";
import { KIND_DELTAS, KIND_OBJECTS, KIND_REFS, type Row, decodeCaptured, decodePage, decodeRows, encodeCaptured, encodePage, encodeRow } from "./copy-pages.js";
import { moveRefs } from "./refs.js";
import type { Sql } from "./sql.js";
import { deleteMeta, getDeltas, getMany, getMeta, getRefs, putDelta, putStored, setMeta } from "./storage.js";

/** Where a copy is: "refs", then "objects:<session>:<after>", then "deltas:<session>:<after>". */
export type Cursor = string;

// A page is about this many bytes of rows, or one row larger than that: each page is one
// transaction on the copy, so this bounds it whatever the rows are.
export const PAGE_BYTES = 4 << 20;

// An export session outlives its last page by this much.
const SESSION_MS = 10 * 60_000;

const ROWS_PER_QUERY = 100;

type Table = "objects" | "deltas";

/** The oids of the next rows of `table` after `after`, as many as fit in PAGE_BYTES (at least one). */
async function pageOids(d: Sql, table: Table, after: string): Promise<string[]> {
  const picked: string[] = [];
  let size = 0;
  let last = after;

  for (;;) {
    const rows = await d.execute<{ oid: string; n: number }>(`SELECT oid, length(z) AS n FROM ${table} WHERE oid > ? ORDER BY oid LIMIT ?`, last, ROWS_PER_QUERY);

    for (const r of rows) {
      if (picked.length && size + r.n > PAGE_BYTES) return picked;

      picked.push(r.oid);
      size += r.n;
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

/** Captures the refs and opens a session that keeps what they reach from gc. */
async function refsPage(d: Sql): Promise<Buffer> {
  const session = randomBytes(16).toString("hex");
  const refs = [...(await getRefs(d))];

  await d.execute("INSERT INTO exports (id, roots, expires) VALUES (?, ?, ?)", session, refs.map(([, oid]) => oid).join(" "), Date.now() + SESSION_MS);

  return encodePage(KIND_REFS, session, [encodeCaptured({ refs, defaultBranch: (await getMeta(d, "defaultBranch")) ?? "main" })]);
}

/** Renews `session`; false if it has expired or never was. */
async function renewSession(d: Sql, session: string): Promise<boolean> {
  return (await d.execute("UPDATE exports SET expires = ? WHERE id = ? AND expires > ? RETURNING id", Date.now() + SESSION_MS, session, Date.now())).length > 0;
}

/** One page for `cursor`: the refs and a new session, or about PAGE_BYTES of rows. An empty page of rows ends its table. */
export async function exportPage(d: Sql, cursor: Cursor): Promise<Buffer> {
  if (cursor === "refs") return refsPage(d);

  const [table, session = "", after = ""] = cursor.split(":");

  if ((table !== "objects" && table !== "deltas") || !/^[0-9a-f]{32}$/.test(session)) throw new Error(`copy: bad cursor ${cursor}`);

  if (!(await renewSession(d, session))) return refsPage(d);

  const rows = await pageRows(d, table, after);

  return encodePage(table === "objects" ? KIND_OBJECTS : KIND_DELTAS, session, rows.flatMap(encodeRow));
}

/** The roots export sessions keep from gc; expired sessions are dropped. */
export async function exportRoots(d: Sql): Promise<string[]> {
  await d.execute("DELETE FROM exports WHERE expires <= ?", Date.now());

  return (await d.execute<{ roots: string }>("SELECT roots FROM exports")).flatMap((r) => r.roots.split(" ").filter(Boolean));
}

/** True between a copy's first page and its last. */
export async function copyUnderWay(d: Sql): Promise<boolean> {
  return (await getMeta(d, "copy:source")) !== null && (await getMeta(d, "copiedFrom")) === null;
}

/** Starts a copy from `source` (the source's name for this host), or finds where one from it stopped; null when done. */
export async function copyCursor(d: Sql, source: string): Promise<Cursor | null> {
  const recorded = (await getMeta(d, "copiedFrom")) ?? (await getMeta(d, "copy:source"));

  if (recorded !== null && recorded !== source) throw new Error(`this repository is a copy of ${recorded}, not of ${source}`);

  if (await getMeta(d, "copiedFrom")) return null;

  const cursor = await getMeta(d, "copy:cursor");

  if (cursor) return cursor;

  await setMeta(d, "copy:source", source);

  return "refs";
}

async function saveCursor(d: Sql, cursor: Cursor): Promise<Cursor> {
  await setMeta(d, "copy:cursor", cursor);

  return cursor;
}

/** Imports one page and returns the cursor of the next, or null when the copy is complete. */
export async function importPage(d: Sql, page: Buffer): Promise<Cursor | null> {
  const { kind, session, body } = decodePage(page);

  if (kind === KIND_REFS) {
    decodeCaptured(body);

    return d.transaction(async (tx) => {
      await setMeta(tx, "copy:refs", body.toString("hex"));

      return saveCursor(tx, `objects:${session}:`);
    });
  }

  const rows = decodeRows(body);
  const table = kind === KIND_OBJECTS ? "objects" : "deltas";

  if (rows.length === 0 && table === "objects") return saveCursor(d, `deltas:${session}:`);

  if (rows.length === 0) {
    await finish(d);

    return null;
  }

  return d.transaction(async (tx) => {
    for (const r of rows) {
      if ("base" in r) await putDelta(tx, r.oid, r);
      else await putStored(tx, r, undefined);
    }

    return saveCursor(tx, `${table}:${session}:${rows.at(-1)?.oid ?? ""}`);
  });
}

/**
 * The captured refs land, each only on a whole graph, and the copy is marked done, in one
 * transaction. A graph with a gap (an export session that expired between pages) lands
 * nothing: the copy starts over from the refs.
 */
async function finish(d: Sql) {
  try {
    await d.transaction(async (tx) => {
      const captured = decodeCaptured(Buffer.from((await getMeta(tx, "copy:refs")) ?? "", "hex"));
      const results = await moveRefs(tx, captured.refs.map(([name, oid]) => ({ name, expect: null, to: oid })));

      for (const r of results) if (!r.ok) throw new CopyGap(`${r.name}: ${r.reason}`);

      await setMeta(tx, "defaultBranch", captured.defaultBranch);
      await setMeta(tx, "copiedFrom", (await getMeta(tx, "copy:source")) ?? "");

      for (const k of ["copy:refs", "copy:cursor", "copy:source"]) await deleteMeta(tx, k);
    });
  } catch (e) {
    if (!(e instanceof CopyGap)) throw e;

    await saveCursor(d, "refs");
    throw new Error(`the copy is missing objects (${e.message}); it starts over`);
  }
}

class CopyGap extends Error {}
