// Copying a repository page by page, over any transport: the source exports a page for a
// cursor, the copy imports it and says which cursor comes next. The refs are captured first,
// so they name objects the pages that follow will bring; they land last, in one transaction.
// Every page is imported in one transaction with its cursor, so a copy resumes where it stopped.
import type { ObjectType } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import type { Sql } from "./sql.js";
import { deleteMeta, deltaRowsAfter, getMeta, getRefs, objectRowsAfter, putDelta, putStored, setMeta } from "./storage.js";

/** Where a copy is: "refs", then "objects:<after>", then "deltas:<after>". */
export type Cursor = string;

const PAGE_BYTES = 4 << 20;
const ROWS_PER_QUERY = 100;
const KIND_REFS = 0;
const KIND_OBJECTS = 1;
const KIND_DELTAS = 2;
const TYPE_CODE = { commit: 1, tree: 2, blob: 3, tag: 4 } as const satisfies Record<ObjectType, number>;
const CODE_TYPE = new Map<number, ObjectType>([[1, "commit"], [2, "tree"], [3, "blob"], [4, "tag"]]);

type Row = StoredObject | (StoredDelta & { oid: string });

interface CapturedRefs {
  refs: [string, string][];
  defaultBranch: string;
}

/**
 * Per row: the oid (20 bytes), a type code (0 for a delta row, then its base's 20 bytes), the
 * size and the compressed length (4 bytes each), and the compressed bytes.
 */
function encodeRow(r: Row): Buffer[] {
  const head = Buffer.alloc("base" in r ? 49 : 29);

  head.write(r.oid, 0, "hex");

  if ("base" in r) head.write(r.base, 21, "hex");
  else head.writeUInt8(TYPE_CODE[r.type], 20);

  head.writeUInt32BE(r.size, head.length - 8);
  head.writeUInt32BE(r.z.length, head.length - 4);

  return [head, r.z];
}

function decodeRows(b: Buffer): Row[] {
  const out: Row[] = [];
  let p = 0;

  while (p < b.length) {
    const oid = b.subarray(p, p + 20).toString("hex");
    const code = b.readUInt8(p + 20);

    p += 21;

    const base = code === 0 ? b.subarray(p, p + 20).toString("hex") : undefined;

    if (base !== undefined) p += 20;

    const size = b.readUInt32BE(p);
    const zlen = b.readUInt32BE(p + 4);

    p += 8;

    const z = Buffer.from(b.subarray(p, p + zlen));
    const type = CODE_TYPE.get(code);

    p += zlen;

    if (base !== undefined) out.push({ oid, base, size, z });
    else if (type !== undefined) out.push({ oid, type, size, z });
    else throw new Error(`copy: bad row type ${code}`);
  }

  return out;
}

async function rowsAfter(d: Sql, table: "objects" | "deltas", after: string): Promise<Row[]> {
  return table === "objects" ? objectRowsAfter(d, after, ROWS_PER_QUERY) : deltaRowsAfter(d, after, ROWS_PER_QUERY);
}

/** One page for `cursor`: the refs, or about PAGE_BYTES of rows. An empty page of rows ends its table. */
export async function exportPage(d: Sql, cursor: Cursor): Promise<Buffer> {
  if (cursor === "refs") {
    const captured: CapturedRefs = { refs: [...(await getRefs(d))], defaultBranch: (await getMeta(d, "defaultBranch")) ?? "main" };

    return Buffer.concat([Buffer.from([KIND_REFS]), encodeCaptured(captured)]);
  }

  const [table, after = ""] = cursor.split(":");

  if (table !== "objects" && table !== "deltas") throw new Error(`copy: bad cursor ${cursor}`);

  const parts: Buffer[] = [Buffer.from([table === "objects" ? KIND_OBJECTS : KIND_DELTAS])];
  let size = 0;
  let last = after;

  while (size < PAGE_BYTES) {
    const rows = await rowsAfter(d, table, last);

    if (!rows.length) break;

    for (const r of rows) {
      const encoded = encodeRow(r);

      parts.push(...encoded);
      size += encoded.reduce((n, b) => n + b.length, 0);
      last = r.oid;
    }
  }

  return Buffer.concat(parts);
}

/** The refs page: the default branch, then per ref its oid (20 bytes) and name, each name after its length (2 bytes). */
function encodeCaptured(c: CapturedRefs): Buffer {
  const text = (s: string) => {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(2);

    len.writeUInt16BE(b.length);

    return [len, b];
  };

  return Buffer.concat([...text(c.defaultBranch), ...c.refs.flatMap(([name, oid]) => [Buffer.from(oid, "hex"), ...text(name)])]);
}

function decodeCaptured(b: Buffer): CapturedRefs {
  let p = 0;

  const text = () => {
    const len = b.readUInt16BE(p);
    const s = b.subarray(p + 2, p + 2 + len).toString("utf8");

    p += 2 + len;

    return s;
  };

  const defaultBranch = text();
  const refs: [string, string][] = [];

  while (p < b.length) {
    const oid = b.subarray(p, p + 20).toString("hex");

    p += 20;
    refs.push([text(), oid]);
  }

  return { refs, defaultBranch };
}

/** True between a copy's first page and its last. */
export async function copyUnderWay(d: Sql): Promise<boolean> {
  return (await getMeta(d, "copy:source")) !== null && (await getMeta(d, "copiedFrom")) === null;
}

/** Starts a copy from `source` (a name, for the record), or finds where one stopped; null when done. */
export async function copyCursor(d: Sql, source: string): Promise<Cursor | null> {
  if (await getMeta(d, "copiedFrom")) return null;

  const cursor = await getMeta(d, "copy:cursor");

  if (cursor) return cursor;

  await setMeta(d, "copy:source", source);

  return "refs";
}

/** Imports one page and returns the cursor of the next, or null when the copy is complete. */
export async function importPage(d: Sql, page: Buffer): Promise<Cursor | null> {
  const kind = page.readUInt8(0);
  const body = page.subarray(1);

  if (kind === KIND_REFS) {
    decodeCaptured(body);

    return d.transaction(async (tx) => {
      await setMeta(tx, "copy:refs", body.toString("hex"));
      await setMeta(tx, "copy:cursor", "objects:");

      return "objects:";
    });
  }

  const rows = decodeRows(body);
  const table = kind === KIND_OBJECTS ? "objects" : "deltas";

  if (rows.length === 0 && table === "objects") {
    await setMeta(d, "copy:cursor", "deltas:");

    return "deltas:";
  }

  if (rows.length === 0) {
    await finish(d);

    return null;
  }

  const next = `${table}:${rows.at(-1)?.oid ?? ""}`;

  await d.transaction(async (tx) => {
    for (const r of rows) {
      if ("base" in r) await putDelta(tx, r.oid, r);
      else await putStored(tx, r, undefined);
    }

    await setMeta(tx, "copy:cursor", next);
  });

  return next;
}

/** The captured refs land, and the copy is marked done, in one transaction. */
async function finish(d: Sql) {
  await d.transaction(async (tx) => {
    const captured = decodeCaptured(Buffer.from((await getMeta(tx, "copy:refs")) ?? "", "hex"));

    for (const [name, oid] of captured.refs) await tx.execute("INSERT OR REPLACE INTO refs (name, oid) VALUES (?, ?)", name, oid);

    await setMeta(tx, "defaultBranch", captured.defaultBranch);
    await setMeta(tx, "copiedFrom", (await getMeta(tx, "copy:source")) ?? "");

    for (const k of ["copy:refs", "copy:cursor", "copy:source"]) await deleteMeta(tx, k);
  });
}
