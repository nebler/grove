import { FIRST_ANSWER_BUFFER_BYTES, RUN_BYTES } from "../limits.js";
import type { SpecialFile } from "./addon.js";
import { OID_HEX_BYTES, type ObjectType, type WalkBodyType, ZERO } from "./objects.js";
import type { Entry } from "./selected.js";

const latin1Of = (packed: Uint8Array) => Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength).toString("latin1");

export const packIds = (ids: string[]) => Buffer.from(ids.join(""), "latin1");

export function unpackIds(ids: Uint8Array): string[] {
  const text = latin1Of(ids);
  const out: string[] = [];

  for (let at = 0; at < text.length; at += OID_HEX_BYTES) out.push(text.slice(at, at + OID_HEX_BYTES));

  return out;
}

const ID_AND_CODE_BYTES = OID_HEX_BYTES + 1;
const ID_AND_TWO_CODES_BYTES = ID_AND_CODE_BYTES + 1;
const BODY_LENGTH_BYTES = 8;
const BODY_HEADER_BYTES = ID_AND_CODE_BYTES + BODY_LENGTH_BYTES;
const HIGH_LENGTH_WORD_OFFSET = ID_AND_CODE_BYTES + 4;
const UINT32_RANGE = 2 ** 32;
const PLAN_ENTRY_BYTES = 2 * OID_HEX_BYTES + 1;

const OBJECT_TYPE_CODE: Record<ObjectType, string> = { commit: "c", tree: "r", tag: "t", blob: "b" };

export const packStoredObjects = (objects: { oid: string; type: ObjectType }[]) => Buffer.from(objects.map((o) => `${o.oid}${OBJECT_TYPE_CODE[o.type]}`).join(""), "latin1");

function specialFileOf(code: string | undefined): SpecialFile {
  if (code === "m") return "gitmodules";

  if (code === "a") return "gitattributes";

  throw new Error(`the check named a special file of kind ${JSON.stringify(code)}`);
}

export function unpackSpecialFiles(packedFiles: Uint8Array): { oid: string; kind: SpecialFile }[] {
  const text = latin1Of(packedFiles);
  const out: { oid: string; kind: SpecialFile }[] = [];

  for (let at = 0; at < text.length; at += ID_AND_CODE_BYTES) {
    const kindAt = at + OID_HEX_BYTES;

    out.push({ oid: text.slice(at, kindAt), kind: specialFileOf(text[kindAt]) });
  }

  return out;
}

export function unpackParentPairs(packedPairs: Uint8Array): [oid: string, parent: string | undefined][] {
  const ids = unpackIds(packedPairs);
  const out: [string, string | undefined][] = [];

  for (let i = 0; i < ids.length; i += 2) {
    const oid = ids[i]!;
    const parent = ids[i + 1]!;

    out.push([oid, oid === parent ? undefined : parent]);
  }

  return out;
}

export const packBasePairs = (ids: string[], bases: ReadonlyMap<string, string>) => Buffer.from(ids.map((id) => id + (bases.get(id) ?? ZERO)).join(""), "latin1");

export function unpackPlanEntries(packedEntries: Uint8Array): Entry[] {
  const text = latin1Of(packedEntries);
  const out: Entry[] = [];

  for (let at = 0; at < text.length; at += PLAN_ENTRY_BYTES) {
    const baseAt = at + OID_HEX_BYTES;
    const flagAt = baseAt + OID_HEX_BYTES;
    const base = text.slice(baseAt, flagAt);

    out.push({ oid: text.slice(at, baseAt), base: base === ZERO ? undefined : base, isBase: text[flagAt] === "1" });
  }

  return out;
}

export class Answers {
  readonly #walk: { answer(bytes: Uint8Array): void };
  readonly #runBytes: number;
  #buffer = Buffer.alloc(0);
  #at = 0;

  constructor(walk: { answer(bytes: Uint8Array): void }, runBytes = RUN_BYTES) {
    this.#walk = walk;
    this.#runBytes = runBytes;
  }

  missing(oid: string) {
    this.#writeCode(oid, "m");
  }

  spent(oid: string) {
    this.#writeCode(oid, "s");
  }

  blob(oid: string) {
    this.#writeCode(oid, "b");
  }

  unread(oid: string, type: ObjectType) {
    this.#writeCode(oid, "u", type);
  }

  whole(oid: string, type: ObjectType) {
    this.#writeCode(oid, "w", type);
  }

  #writeCode(oid: string, code: "m" | "s" | "b" | "u" | "w", type?: ObjectType) {
    const recordBytes = type === undefined ? ID_AND_CODE_BYTES : ID_AND_TWO_CODES_BYTES;
    const recordStart = this.#reserve(recordBytes);

    this.#buffer.write(oid + code + (type === undefined ? "" : OBJECT_TYPE_CODE[type]), recordStart, recordBytes, "latin1");
  }

  body(oid: string, type: WalkBodyType, data: Buffer) {
    const length = BODY_HEADER_BYTES + data.length;

    if (length > this.#runBytes) {
      this.flush();
      this.#walk.answer(writeBodyAnswer(Buffer.allocUnsafe(length), 0, oid, type, data));

      return;
    }

    const recordStart = this.#reserve(length);

    writeBodyAnswer(this.#buffer, recordStart, oid, type, data);
  }

  flush() {
    if (this.#at) this.#walk.answer(this.#buffer.subarray(0, this.#at));

    this.#at = 0;
  }

  #reserve(length: number): number {
    if (this.#at + length > this.#runBytes) this.flush();

    const need = this.#at + length;

    if (need > this.#buffer.length) {
      let room = Math.max(this.#buffer.length, FIRST_ANSWER_BUFFER_BYTES);

      while (room < need) room *= 2;

      const grown = Buffer.allocUnsafe(Math.min(room, this.#runBytes));

      this.#buffer.copy(grown, 0, 0, this.#at);
      this.#buffer = grown;
    }

    const start = this.#at;

    this.#at = need;

    return start;
  }
}

function writeBodyAnswer(out: Buffer, at: number, oid: string, type: WalkBodyType, data: Buffer): Buffer {
  out.write(oid, at, OID_HEX_BYTES, "latin1");
  const code = OBJECT_TYPE_CODE[type];

  out.write(code, at + OID_HEX_BYTES, 1, "latin1");
  out.writeUInt32LE(data.length % UINT32_RANGE, at + ID_AND_CODE_BYTES);
  out.writeUInt32LE(Math.floor(data.length / UINT32_RANGE), at + HIGH_LENGTH_WORD_OFFSET);
  data.copy(out, at + BODY_HEADER_BYTES);

  return out;
}
