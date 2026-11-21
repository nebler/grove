import { FIRST_ANSWER_BUFFER_BYTES, RUN_BYTES } from "../limits.js";
import type { ObjectType } from "./objects.js";
import type { StoredObject } from "./pack.js";
import { decompress } from "./zlib.js";

export const OID_HEX_BYTES = 40;

export const packIds = (ids: string[]) => Buffer.from(ids.join(""), "latin1");

export function unpackIds(ids: Uint8Array): string[] {
  const text = Buffer.from(ids.buffer, ids.byteOffset, ids.byteLength).toString("latin1");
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

export const OBJECT_TYPE_CODE: Record<ObjectType, string> = { commit: "c", tree: "r", tag: "t", blob: "b" };


export type WalkBodyType = Exclude<ObjectType, "blob">;

export function inflateWalkBody(object: StoredObject): { type: WalkBodyType; data: Buffer } {
  if (object.type === "blob") throw new Error(`the walk did not ask for blob body ${object.oid}`);

  return { type: object.type, data: decompress(object.z, object.size) };
}

export class Answers {
  readonly #walk: { answer(bytes: Uint8Array): void };
  #buffer = Buffer.alloc(0);
  #at = 0;

  constructor(walk: { answer(bytes: Uint8Array): void }) {
    this.#walk = walk;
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

  storedBody(object: StoredObject) {
    const { type, data } = inflateWalkBody(object);

    this.body(object.oid, type, data);
  }

  body(oid: string, type: WalkBodyType, data: Buffer) {
    const length = BODY_HEADER_BYTES + data.length;

    if (length > RUN_BYTES) {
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
    if (this.#at + length > RUN_BYTES) this.flush();

    const need = this.#at + length;

    if (need > this.#buffer.length) {
      let room = Math.max(this.#buffer.length, FIRST_ANSWER_BUFFER_BYTES);

      while (room < need) room *= 2;

      const grown = Buffer.allocUnsafe(Math.min(room, RUN_BYTES));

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
