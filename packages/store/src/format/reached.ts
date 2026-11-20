// Which of some ids the refs reach, through commits and tags: the walk a fetch makes for its haves
// (`commonCommits`) and its wants (`unreachable`) in select.ts. Two implementations, which
// switch/walk.ts chooses between: the TypeScript's (`tsReached`, moved here from select.ts as it was),
// and a driver of the Rust's walk (`rustReached`, the core's `walk::Reach` through a binding's
// `ReachWalk`), which issues the same queries in the same order and charges the same meter in the
// same order, so that the two stop at the same row when the meter's `reach` runs out, and a fetch's
// second walk finds the same `reach` left after its first. Nothing here imports a binding: the
// switch hands the driver its walks.
import type { Db } from "../db.js";
import { READ_BATCH, RUN_BYTES, chunks } from "../sql.js";
import { parseCommit, tagTarget } from "./objects.js";
import { decompress } from "./zlib.js";

/** Which of `targets` the refs reach. */
export type Reached = (d: Db, targets: string[]) => Promise<Set<string>>;

/**
 * The most memory the Rust's walk of one fetch may hold of its own: its ids met, its levels and its
 * scratch space. How many ids that is depends on the history's shape (measured with the addon):
 * 2.51 million for a line of commits, 1.27 million where each commit names 8 parents, 1.02
 * million where the ids all come as refs. A walk past it is refused as a limit, as the
 * meter refuses a request past its own. The TypeScript's walk has no bound of its own but the
 * meter's `reach`, which a walk of commits that each name many parents can pass this before.
 */
export const WALK_BYTES = 64 << 20;

/**
 * Which of `targets` the refs reach: a ref's own object, what an annotated tag points at, or a
 * commit in their history. The refs are read a page at a time, stopping once every target is
 * among them. Then the walk reads commits and tags only, each charged to the meter's `reach`
 * before it is read, and stops when every target is found or `reach` is spent: past it, what is
 * left counts as unreachable. A deleted branch's commit would otherwise cost a walk of the whole
 * history. No statement here is in a transaction, so no write waits for the walk.
 */
export async function tsReached(d: Db, targets: string[]): Promise<Set<string>> {
  const left = new Set(targets);

  if (!left.size) return left;

  const seen = new Set<string>();
  let frontier: string[] = [];
  let spent = false;

  for await (const page of d.refPages()) {
    for (const { oid } of page) {
      if (seen.has(oid)) continue;

      seen.add(oid);
      left.delete(oid);
      frontier.push(oid);
    }

    if (!left.size) break;
  }

  while (left.size && frontier.length && !spent) {
    const next: string[] = [];

    for (const part of chunks(frontier, READ_BATCH)) {
      // A ref may name a tree or a blob: only commits and tags are read.
      const found = await d.lookUpCommitsAndTags(part);
      const i = found.findIndex((s) => !d.meter.take("reach", s.size));

      spent = i >= 0;

      for await (const o of d.objects(spent ? found.slice(0, i) : found)) {
        const data = decompress(o.z, o.size);
        const pointsAt = o.type === "commit" ? parseCommit(data).parents : [tagTarget(data) ?? ""];

        for (const n of pointsAt) {
          if (!n || seen.has(n)) continue;

          seen.add(n);
          left.delete(n);
          next.push(n);
        }
      }

      if (spent) break;
    }

    frontier = next;
  }

  return new Set(targets.filter((t) => !left.has(t)));
}

/**
 * A binding's `ReachWalk`, as the switch hands it: its errors already the store's (a limit a
 * LimitError, a body that cannot be read an InputError, each with the core's code).
 */
export interface Walk {
  tips(page: Uint8Array): boolean;
  step(maxIds: number): Uint8Array | "wait" | "done";
  answer(answers: Uint8Array): void;
  reached(ids: Uint8Array): Uint8Array;
  mark(stored: Uint8Array): Uint8Array;
  work(): number;
  close(): void;
}

/** A walk over history (a fetch's, here) or over everything (gc's, in marked.ts). */
export type NewWalk = (limits: { maxBytes: number }, targets: Uint8Array, scope?: "history" | "everything") => Walk;

/** Ids as a walk takes them: 40 hex digits each, one after another (index.d.ts). */
export const packed = (ids: string[]) => Buffer.from(ids.join(""), "latin1");

/** The ids a step handed out. */
export function unpacked(ids: Uint8Array): string[] {
  const text = Buffer.from(ids.buffer, ids.byteOffset, ids.byteLength).toString("latin1");
  const out: string[] = [];

  for (let at = 0; at < text.length; at += 40) out.push(text.slice(at, at + 40));

  return out;
}

/** A record's head: the id, its type's byte, and the body's length in 8 bytes (index.d.ts). */
const HEAD = 49;

/** The room an `Answers` starts with; it doubles as records need, up to RUN_BYTES. */
const FIRST_ROOM = 64 << 10;

/**
 * A walk's answers, packed as index.d.ts says, given to the walk as they come: each record is
 * written into one buffer, which is handed to `walk.answer` before a record would take it past
 * RUN_BYTES, and at the end of the step. So the driver holds at most RUN_BYTES of records beside
 * the run of compressed rows `d.objects` read, as the TypeScript holds one body beside that run. A
 * body larger than RUN_BYTES goes in a call of its own, in a buffer made for it: then the driver
 * holds that body twice, as it was inflated and as its record, beside the run.
 */
export class Answers {
  readonly #walk: Pick<Walk, "answer">;
  #buffer = Buffer.alloc(0);
  #at = 0;

  /** For a walk, a push's check (checked.ts) or a fetch's selection (selected.ts), whose answers are packed alike. */
  constructor(walk: Pick<Walk, "answer">) {
    this.#walk = walk;
  }

  missing(oid: string) {
    this.#room(41).write(`${oid}m`, this.#at - 41, 41, "latin1");
  }

  spent(oid: string) {
    this.#room(41).write(`${oid}s`, this.#at - 41, 41, "latin1");
  }

  /** A blob that is there, not read: gc's walk asks for one a ref or a tag names. */
  blob(oid: string) {
    this.#room(41).write(`${oid}b`, this.#at - 41, 41, "latin1");
  }

  /** An object there whose body was not read, of `type`: a fetch's selection alone takes one. */
  unread(oid: string, type: string) {
    const letter = type === "commit" ? "c" : type === "tree" ? "r" : type === "tag" ? "t" : "b";

    this.#room(42).write(`${oid}u${letter}`, this.#at - 42, 42, "latin1");
  }

  /** An object out of quarantine, of `type`, which an earlier push found whole: a push's check alone takes one. */
  whole(oid: string, type: string) {
    const letter = type === "commit" ? "c" : type === "tree" ? "r" : type === "tag" ? "t" : "b";

    this.#room(42).write(`${oid}w${letter}`, this.#at - 42, 42, "latin1");
  }

  /**
   * A body: a commit's, a tree's (gc's walk and a push's check alone ask for one), or any other object's as a tag's,
   * as the fetch's TypeScript reads any object that is not a commit as a tag.
   */
  body(oid: string, type: string, data: Buffer) {
    const length = HEAD + data.length;

    if (length > RUN_BYTES) {
      this.end();
      this.#walk.answer(record(Buffer.allocUnsafe(length), 0, oid, type, data));

      return;
    }

    record(this.#room(length), this.#at - length, oid, type, data);
  }

  /** Hands the walk what is packed. */
  end() {
    if (this.#at) this.#walk.answer(this.#buffer.subarray(0, this.#at));

    this.#at = 0;
  }

  /** The buffer, with `length` bytes more taken at its end, once what would pass RUN_BYTES is handed over. */
  #room(length: number): Buffer {
    if (this.#at + length > RUN_BYTES) this.end();

    const need = this.#at + length;

    if (need > this.#buffer.length) {
      let room = Math.max(this.#buffer.length, FIRST_ROOM);

      while (room < need) room *= 2;

      const grown = Buffer.allocUnsafe(Math.min(room, RUN_BYTES));

      this.#buffer.copy(grown, 0, 0, this.#at);
      this.#buffer = grown;
    }

    this.#at = need;

    return this.#buffer;
  }
}

/** Writes a body's record into `out` at `at`, and returns `out`. */
function record(out: Buffer, at: number, oid: string, type: string, data: Buffer): Buffer {
  out.write(oid, at, 40, "latin1");
  out[at + 40] = type === "commit" ? 0x63 : type === "tree" ? 0x72 : 0x74;
  out.writeUInt32LE(data.length % 2 ** 32, at + 41);
  out.writeUInt32LE(Math.floor(data.length / 2 ** 32), at + 45);
  data.copy(out, at + HEAD);

  return out;
}

/**
 * `reached` through the Rust's walk, driven as `walk::Reach`'s module doc says, so that it asks
 * what `tsReached` asks and stops where it stops: no walk and no ref read for no targets; pages of
 * refs until the walk says every target is among them; then a step of READ_BATCH ids at a time
 * (one of `tsReached`'s chunks), looked up as it looks them up, the rows charged to `reach` in the
 * query's order up to the first that does not fit, the bodies of those charged read through
 * `d.objects` and answered in the order it yields them, then `Spent` for the row that did not fit,
 * or else `Missing` for every id the query did not return or `d.objects` left out. A step's
 * answers cross as they come, in one call or several (`Answers`), in that order. `counted` is
 * told the walk's work once it is done.
 */
export function rustReached(newWalk: NewWalk, counted: (work: number) => void, maxBytes = WALK_BYTES): Reached {
  return async (d, targets) => {
    if (!targets.length) return new Set();

    const walk = newWalk({ maxBytes }, packed(targets));

    try {
      for await (const page of d.refPages()) {
        if (walk.tips(packed(page.map((r) => r.oid)))) break;
      }

      // One per walk: its buffer, which grows to what a step's records need up to RUN_BYTES, is
      // used again by every step.
      const answers = new Answers(walk);

      for (let ask = walk.step(READ_BATCH); ask !== "done"; ask = walk.step(READ_BATCH)) {
        // Every id handed out is answered before the next step, so the walk never waits.
        if (ask === "wait") throw new Error("the walk waits for an answer, though every id it handed out was answered");

        const ids = unpacked(ask);
        const found = await d.lookUpCommitsAndTags(ids);
        const i = found.findIndex((s) => !d.meter.take("reach", s.size));
        const answered = new Set<string>();

        for await (const o of d.objects(i >= 0 ? found.slice(0, i) : found)) {
          answers.body(o.oid, o.type, decompress(o.z, o.size));
          answered.add(o.oid);
        }

        const at = found[i];

        if (at) answers.spent(at.oid);
        else for (const id of ids) if (!answered.has(id)) answers.missing(id);

        answers.end();
      }

      const flags = walk.reached(packed(targets));

      counted(walk.work());

      return new Set(targets.filter((_, k) => flags[k] === 1));
    } finally {
      walk.close();
    }
  };
}
