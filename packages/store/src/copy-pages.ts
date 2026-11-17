// The bytes of a copy's pages. Each page starts with its kind and the export session it belongs
// to (16 bytes), so the copy knows from the page alone which cursor comes next.
import type { ObjectType } from "./format/objects.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";

export const KIND_REFS = 0;
export const KIND_OBJECTS = 1;
export const KIND_DELTAS = 2;

const TYPE_CODE = { commit: 1, tree: 2, blob: 3, tag: 4 } as const satisfies Record<ObjectType, number>;
const CODE_TYPE = new Map<number, ObjectType>([[1, "commit"], [2, "tree"], [3, "blob"], [4, "tag"]]);

export type Row = StoredObject | (StoredDelta & { oid: string });

/** A refs page: a run of the source's refs in name order, and whether the run is the last. */
export interface CapturedRefs {
  refs: [string, string][];
  defaultBranch: string;
  /** The source's ref version when the session began: a later refs page needs it unchanged. */
  version: string;
  last: boolean;
}

/** Refuses a page that ends inside what it says comes next: a short read would make a short row. */
function need(b: Buffer, p: number, n: number) {
  if (p + n > b.length) throw new Error(`copy: a page truncated at ${p}`);
}

export interface Page {
  kind: number;
  session: string;
  body: Buffer;
}

export const encodePage = (kind: number, session: string, body: Buffer[]) => Buffer.concat([Buffer.from([kind]), Buffer.from(session, "hex"), ...body]);

export function decodePage(b: Buffer): Page {
  need(b, 0, 17);

  return { kind: b.readUInt8(0), session: b.subarray(1, 17).toString("hex"), body: b.subarray(17) };
}

/**
 * Per row: the oid (20 bytes), a type code (0 for a delta row, then its base's 20 bytes), the
 * size and the compressed length (4 bytes each), and the compressed bytes.
 */
export function encodeRow(r: Row): Buffer[] {
  const head = Buffer.alloc("base" in r ? 49 : 29);

  head.write(r.oid, 0, "hex");

  if ("base" in r) head.write(r.base, 21, "hex");
  else head.writeUInt8(TYPE_CODE[r.type], 20);

  head.writeUInt32BE(r.size, head.length - 8);
  head.writeUInt32BE(r.z.length, head.length - 4);

  return [head, r.z];
}

/** A page's rows; a size over `maxSize` (the copy's per-file limit) is refused before anything inflates it. */
export function decodeRows(b: Buffer, maxSize = Infinity): Row[] {
  const out: Row[] = [];
  let p = 0;

  while (p < b.length) {
    need(b, p, 21);

    const oid = b.subarray(p, p + 20).toString("hex");
    const code = b.readUInt8(p + 20);

    p += 21;

    if (code === 0) need(b, p, 20);

    const base = code === 0 ? b.subarray(p, p + 20).toString("hex") : undefined;

    if (base !== undefined) p += 20;

    need(b, p, 8);

    const size = b.readUInt32BE(p);
    const zlen = b.readUInt32BE(p + 4);

    p += 8;

    if (size > maxSize) throw new Error(`copy: a row of ${size} bytes, over the limit of ${maxSize}`);

    need(b, p, zlen);

    const z = Buffer.from(b.subarray(p, p + zlen));
    const type = CODE_TYPE.get(code);

    p += zlen;

    if (base !== undefined) out.push({ oid, base, size, z });
    else if (type !== undefined) out.push({ oid, type, size, z });
    else throw new Error(`copy: bad row type ${code}`);
  }

  return out;
}

const text = (s: string) => {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(2);

  len.writeUInt16BE(b.length);

  return [len, b];
};

/** What a ref adds to a refs page: its oid, its name and the name's length. */
export const refBytes = (name: string) => 22 + Buffer.byteLength(name);

/** The refs page: last or not (1 byte), the default branch and the version, then per ref its oid (20 bytes) and name; each text after its length (2 bytes). */
export function encodeCaptured(c: CapturedRefs): Buffer {
  return Buffer.concat([Buffer.from([c.last ? 1 : 0]), ...text(c.defaultBranch), ...text(c.version), ...c.refs.flatMap(([name, oid]) => [Buffer.from(oid, "hex"), ...text(name)])]);
}

export function decodeCaptured(b: Buffer): CapturedRefs {
  let p = 1;

  const read = () => {
    need(b, p, 2);

    const len = b.readUInt16BE(p);

    need(b, p + 2, len);

    const s = b.subarray(p + 2, p + 2 + len).toString("utf8");

    p += 2 + len;

    return s;
  };

  need(b, 0, 1);

  const last = b.readUInt8(0) === 1;
  const defaultBranch = read();
  const version = read();
  const refs: [string, string][] = [];

  while (p < b.length) {
    need(b, p, 20);

    const oid = b.subarray(p, p + 20).toString("hex");

    p += 20;
    refs.push([read(), oid]);
  }

  return { refs, defaultBranch, version, last };
}
