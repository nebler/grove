import { FIRST_ANSWER_BUFFER_BYTES, RUN_BYTES } from "../limits.js";
import type { ObjectType } from "./objects.js";

export const OID_HEX_BYTES = 40;

/** Ids as a walk takes them: 40 hex digits each, one after another (index.d.ts). */
export const packIds = (ids: string[]) => Buffer.from(ids.join(""), "latin1");

/** The ids a step handed out. */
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

/** The room an `Answers` starts with; it doubles as records need, up to RUN_BYTES. */

/**
 * A walk's answers, packed as index.d.ts says, given to the walk as they come: each record is
 * written into one buffer, which is handed to `walk.answer` before a record would take it past
 * RUN_BYTES, and at the end of the step. So the driver holds at most RUN_BYTES of records beside
 * the compressed rows `d.objects` read and the body being copied. A
 * body larger than RUN_BYTES goes in a call of its own, in a buffer made for it: then the driver
 * holds that body twice, as it was inflated and as its record, beside the run.
 */
export class Answers {
  readonly #walk: { answer(bytes: Uint8Array): void };
  #buffer = Buffer.alloc(0);
  #at = 0;

  /** For a walk, a push's check (checked.ts) or a fetch's selection (selected.ts), whose answers are packed alike. */
  constructor(walk: { answer(bytes: Uint8Array): void }) {
    this.#walk = walk;
  }

  missing(oid: string) {
    this.#writeCode(oid, "m");
  }

  spent(oid: string) {
    this.#writeCode(oid, "s");
  }

  /** A blob that is there, not read: gc's walk asks for one a ref or a tag names. */
  blob(oid: string) {
    this.#writeCode(oid, "b");
  }

  /** An object there whose body was not read, of `type`: a fetch's selection alone takes one. */
  unread(oid: string, type: ObjectType) {
    this.#writeCode(oid, "u", type);
  }

  /** An object out of quarantine, of `type`, which an earlier push found whole: a push's check alone takes one. */
  whole(oid: string, type: ObjectType) {
    this.#writeCode(oid, "w", type);
  }

  #writeCode(oid: string, code: "m" | "s" | "b" | "u" | "w", type?: ObjectType) {
    const recordBytes = type === undefined ? ID_AND_CODE_BYTES : ID_AND_TWO_CODES_BYTES;
    const recordStart = this.#reserve(recordBytes);

    this.#buffer.write(oid + code + (type === undefined ? "" : OBJECT_TYPE_CODE[type]), recordStart, recordBytes, "latin1");
  }

  /**
   * An inflated commit, tag, or tree. Only garbage collection and push checks ask for trees.
   */
  body(oid: string, type: ObjectType, data: Buffer) {
    const length = BODY_HEADER_BYTES + data.length;

    if (length > RUN_BYTES) {
      this.flush();
      this.#walk.answer(writeBodyAnswer(Buffer.allocUnsafe(length), 0, oid, type, data));

      return;
    }

    const recordStart = this.#reserve(length);

    writeBodyAnswer(this.#buffer, recordStart, oid, type, data);
  }

  /** Hands the walk what is packed. */
  flush() {
    if (this.#at) this.#walk.answer(this.#buffer.subarray(0, this.#at));

    this.#at = 0;
  }

  /** The buffer, with `length` bytes more taken at its end, once what would pass RUN_BYTES is handed over. */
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

/** Writes a body's record into `out` at `at`, and returns `out`. */
function writeBodyAnswer(out: Buffer, at: number, oid: string, type: ObjectType, data: Buffer): Buffer {
  out.write(oid, at, OID_HEX_BYTES, "latin1");
  const code = OBJECT_TYPE_CODE[type === "blob" ? "tag" : type];

  out.write(code, at + OID_HEX_BYTES, 1, "latin1");
  out.writeUInt32LE(data.length % UINT32_RANGE, at + ID_AND_CODE_BYTES);
  out.writeUInt32LE(Math.floor(data.length / UINT32_RANGE), at + HIGH_LENGTH_WORD_OFFSET);
  data.copy(out, at + BODY_HEADER_BYTES);

  return out;
}
