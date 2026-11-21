export type ObjectType = "commit" | "tree" | "blob" | "tag";

export type WalkBodyType = Exclude<ObjectType, "blob">;

export const OID_HEX_BYTES = 40;
export const OID_RAW_BYTES = OID_HEX_BYTES / 2;
export const ZERO = "0".repeat(OID_HEX_BYTES);

const NON_OID_DIGIT = /[^0-9a-f]/;

export const isOid = (id: string) => id.length === OID_HEX_BYTES && !NON_OID_DIGIT.test(id);

const dec = new TextDecoder();

export interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
}

export interface RawEntry {
  mode: string;
  name: Buffer;
  oid: string;
}

export const TREE_MODE = "40000";
export const SUBMODULE_MODE = "160000";

export function* rawEntries(data: Uint8Array): Generator<RawEntry> {
  const tree = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let entryStart = 0;

  while (entryStart < tree.length) {
    const modeEnd = tree.indexOf(0x20, entryStart);
    const nameEnd = tree.indexOf(0, modeEnd);
    const oidStart = nameEnd + 1;
    const entryEnd = oidStart + OID_RAW_BYTES;

    if (modeEnd < 0 || nameEnd < 0 || entryEnd > tree.length) throw new Error("truncated tree entry");

    yield {
      mode: tree.subarray(entryStart, modeEnd).toString("latin1"),
      name: tree.subarray(modeEnd + 1, nameEnd),
      oid: tree.toString("hex", oidStart, entryEnd),
    };
    entryStart = entryEnd;
  }
}

const sortKey = (e: RawEntry) => (e.mode === TREE_MODE ? Buffer.concat([e.name, Buffer.from("/")]) : e.name);

export function encodeTree(entries: RawEntry[]): Buffer {
  const sorted = entries.toSorted((a, b) => Buffer.compare(sortKey(a), sortKey(b)));

  return Buffer.concat(sorted.flatMap((e) => [Buffer.from(`${e.mode} `), e.name, Buffer.from([0]), Buffer.from(e.oid, "hex")]));
}

export interface Commit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

interface Header {
  lines: string[];
  body: string;
}

function headerOf(data: Uint8Array): Header {
  const s = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1");
  const split = s.indexOf("\n\n");
  const head = split < 0 ? s.replace(/\n$/, "") : s.slice(0, split);

  return { lines: head.split("\n"), body: split < 0 ? "" : s.slice(split + 2) };
}

const text = (latin1: string) => dec.decode(Buffer.from(latin1, "latin1"));

export function parseCommit(data: Uint8Array): Commit {
  const { lines, body } = headerOf(data);
  const c: Commit = { tree: "", parents: [], author: "", committer: "", message: text(body) };
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let lineIndex = 0;
  let lineStartBytes = 0;

  const copyObjectIdFromBytes = (fieldBytes: number) => {
    const line = lines[lineIndex++] ?? "";
    const id = b.toString("latin1", lineStartBytes + fieldBytes, lineStartBytes + line.length);

    lineStartBytes += line.length + 1;

    return id;
  };

  if (lines[0]?.startsWith("tree ")) c.tree = copyObjectIdFromBytes("tree ".length);

  while (lines[lineIndex]?.startsWith("parent ") === true) c.parents.push(copyObjectIdFromBytes("parent ".length));

  for (const line of lines.slice(lineIndex)) {
    if (!c.author && line.startsWith("author ")) c.author = text(line.slice("author ".length));
    else if (!c.committer && line.startsWith("committer ")) c.committer = text(line.slice("committer ".length));
  }

  return c;
}

export function encodeCommit(c: Commit): Buffer {
  const lines = [`tree ${c.tree}`, ...c.parents.map((p) => `parent ${p}`), `author ${c.author}`, `committer ${c.committer}`];

  return Buffer.from(`${lines.join("\n")}\n\n${c.message}`);
}
