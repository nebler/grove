// A repository's side of a copy of it (copy.ts imports what this exports): pages of its refs,
// then of its objects and deltas, each at most PAGE_BYTES, framing included, or one row alone.
//
// The first refs page begins an export session, a pin (pins.ts); each refs page adds its refs'
// targets to it in the transaction that reads them, so the source's gc keeps what they reach
// until the session expires. A later refs page needs the refs unmoved since the first
// (`refsVersion`), so the copy captures one moment: otherwise, or once the session expired, the
// copy gets the first refs page of a new session.
import { type Budget, unboundedJob } from "./budget.js";
import { KIND_DELTAS, KIND_OBJECTS, KIND_REFS, type Row, encodeCaptured, encodePage, encodeRow, refBytes } from "./copy-pages.js";
import { pinRoots, renewPin, startPin, unpin } from "./pins.js";
import { getDeltas, readObjects } from "./reads.js";
import type { Sql } from "./sql.js";
import { getMeta } from "./storage.js";

/** Where a copy is: "refs", "refs:<session>:<version>:<after>", "objects:<session>:<after>", then "deltas:<session>:<after>". */
export type Cursor = string;

// Each page is one transaction on the copy, so this bounds it whatever the rows are.
export const PAGE_BYTES = 4 << 20;

// A page's own head: its kind and its session.
const HEAD = 17;

// What a row adds to its compressed bytes in a page (copy-pages.ts): at most a delta row's head.
const ROW_FRAMING = 49;

const ROWS_PER_QUERY = 100;

type Table = "objects" | "deltas";

/** The next rows of `table` after `after`, with their stored sizes, as many as fit in a page (at least one). */
async function pageSizes(d: Sql, table: Table, after: string): Promise<{ oid: string; stored: number; size: number }[]> {
  const picked: { oid: string; stored: number; size: number }[] = [];
  let size = HEAD;

  for (let last = after; ;) {
    const rows = await d.execute<{ oid: string; n: number; size: number }>(`SELECT oid, length(z) AS n, size FROM ${table} WHERE oid > ? ORDER BY oid LIMIT ?`, last, ROWS_PER_QUERY);

    for (const r of rows) {
      if (picked.length && size + r.n + ROW_FRAMING > PAGE_BYTES) return picked;

      picked.push({ oid: r.oid, stored: r.n, size: r.size });
      size += r.n + ROW_FRAMING;
      last = r.oid;
    }

    if (rows.length < ROWS_PER_QUERY) return picked;
  }
}

async function pageRows(d: Sql, table: Table, after: string, budget: Budget): Promise<Row[]> {
  const picked = await pageSizes(d, table, after);

  if (table === "deltas") {
    const deltas = await getDeltas(d, picked, budget);

    return picked.flatMap(({ oid }): Row[] => {
      const r = deltas.get(oid);

      return r ? [{ ...r, oid }] : [];
    });
  }

  const rows: Row[] = [];

  for await (const o of readObjects(d, picked, budget, false)) rows.push(o);

  return rows;
}

/** The refs after `after` that fit in a page of `head` bytes so far (at least one), and whether they are the last. */
async function refsAfter(tx: Sql, after: string, head: number): Promise<{ refs: [string, string][]; last: boolean }> {
  const refs: [string, string][] = [];
  let size = head;

  for (let at = after; ;) {
    const rows = await tx.execute<{ name: string; oid: string }>("SELECT name, oid FROM refs WHERE name > ? ORDER BY name LIMIT ?", at, ROWS_PER_QUERY);

    for (const r of rows) {
      if (refs.length && size + refBytes(r.name) > PAGE_BYTES) return { refs, last: false };

      refs.push([r.name, r.oid]);
      size += refBytes(r.name);
      at = r.name;
    }

    if (rows.length < ROWS_PER_QUERY) return { refs, last: true };
  }
}

interface Session {
  session: string;
  version: string;
  after: string;
}

/** The refs page after `from`, or the first of a new session when `from` is null, ended, or its refs have moved since. */
async function refsPage(d: Sql, from: Session | null): Promise<Buffer> {
  return d.transaction(async (tx) => {
    const version = (await getMeta(tx, "refsVersion")) ?? "0";
    const defaultBranch = (await getMeta(tx, "defaultBranch")) ?? "main";
    const going = from !== null && from.version === version && (await renewPin(tx, from.session));

    if (from !== null && !going) await unpin(tx, from.session);

    const session = going ? from.session : await startPin(tx);
    const head = HEAD + encodeCaptured({ refs: [], defaultBranch, version, last: true }).length;
    const { refs, last } = await refsAfter(tx, going ? from.after : "", head);

    await pinRoots(tx, session, refs.map(([, oid]) => oid));

    return encodePage(KIND_REFS, session, [encodeCaptured({ refs, defaultBranch, version, last })]);
  });
}

/** One page for `cursor`. An empty page of rows ends its table. */
export async function exportPage(d: Sql, cursor: Cursor): Promise<Buffer> {
  if (cursor === "refs") return refsPage(d, null);

  const [table = "", session = "", after = "", ...name] = cursor.split(":");

  if (!["refs", "objects", "deltas"].includes(table) || !/^[0-9a-f]{32}$/.test(session)) throw new Error(`copy: bad cursor ${cursor}`);

  if (table === "refs") return refsPage(d, { session, version: after, after: name.join(":") });

  if (!(await renewPin(d, session))) return refsPage(d, null);

  // The host's own copy of the whole repository, a page at a time.
  const rows = await pageRows(d, table === "objects" ? "objects" : "deltas", after, unboundedJob());

  return encodePage(table === "objects" ? KIND_OBJECTS : KIND_DELTAS, session, rows.flatMap(encodeRow));
}
