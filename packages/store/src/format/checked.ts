// The check before a ref moves: whether everything its new target reaches is there, of the type
// whatever names it says, and well formed by git's strict checks, its .gitmodules and
// .gitattributes too. Driven over the Rust core's `walk::Check` through `addon.ts`, asking
// connected.ts's storage (`CheckStore`) for what it reads and keeps.
//
// New objects wait in quarantine until a ref move checks them. An object out of quarantine was
// found whole by an earlier move, so the walk stops there, as git's stops at what the refs reach.
// The moves of one call share one graph (`Checks`): each object is walked once, however many
// moves name it, and every body walked is charged to the request's meter. A blob a new tree names
// .gitmodules or .gitattributes is checked as that file, new or not, as git's fsck_finish does
// (one blob can have both names), and its verdict is kept, so each blob is parsed as each kind
// once in its life.
import { PARENT_ROW_BYTES, type Sized } from "../db.js";
import { LimitError } from "../errors.js";
import { READ_BATCH, chunks } from "../sql.js";
import { type SpecialFile, addon, checksOf } from "./addon.js";
import type { ObjectType } from "./objects.js";
import { Answers, packed, unpacked } from "./reached.js";

export interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

/** What a move's check found: whole, with what leaves quarantine with the move and whether the ref's old target is still reached; or the reason it is refused. */
export type Checked = { ok: true; checked: string[]; parents: Iterable<[string, string][]>; oldReached: boolean } | { ok: false; reason: string };

/**
 * What a check reads and keeps, as connected.ts holds it: the push's own objects in memory, the
 * stored objects, the verdicts kept on special files, and the request's meter.
 */
export interface CheckStore {
  /** The push's own object, as its pack was read: its type, and the body of a commit, tree or tag while it fits in memory. */
  pushed(oid: string): { type: ObjectType; data?: Buffer } | undefined;
  /** Charges the request's meter for a body walked in memory: LimitError past it. */
  charge(bytes: number): void;
  /** The stored objects among `oids` (at most READ_BATCH), each with whether it is in quarantine. */
  lookUp(oids: string[]): Promise<Sized[]>;
  /** The bodies of `items`, inflated, as they are read (charged); one gone meanwhile is left out. */
  bodies(items: Sized[]): AsyncIterable<{ oid: string; type: ObjectType; data: Buffer }>;
  /** The verdicts kept on `oids` as special files, by `${oid} ${kind}`: a problem's text, or null for none. */
  verdicts(oids: string[]): Promise<Map<string, string | null>>;
  /** A stored object's bytes (charged), or null where there is none. */
  blob(oid: string): Promise<Buffer | null>;
  /** Keeps the verdict on `oid` as the special file `kind`. */
  keep(oid: string, kind: SpecialFile, problem: string | null): Promise<void>;
}

/** The checks of one `moveRefs` call, one root after another on one graph. */
export interface Checks {
  /** Checks `root` on the call's graph, through `store`; `old`, the ref's current target, is asked whether the root still reaches it. */
  check(store: CheckStore, root: Want, old: string | null): Promise<Checked>;
  /** Forgets the graph: the next root starts from nothing. */
  forget(): void;
  /** Frees what the checks hold, at the end of the call. */
  close(): void;
}

/** A call's checks. */
export type NewChecks = () => Checks;

/**
 * The most memory the check of one call may hold of its own: every object its roots meet, what
 * each names, and its scratch. 15.6 MiB held a push of 100,001 objects and 1,001,000 names
 * (`crates/format/src/walk/check.rs`), so this is about four times that. A check past it refuses
 * the move with the limit's text and is closed, its graph with it, where a spent meter forgets the
 * graph of a check that goes on.
 */
export const CHECK_BYTES = 64 << 20;

/**
 * A binding's `CheckWalk` as `addon.ts` wraps it: its errors already the store's (a limit a
 * LimitError, the input's an InputError, each with the core's code).
 */
export interface Check {
  root(id: Uint8Array, mustBe?: ObjectType): void;
  step(maxIds: number): Uint8Array | "wait" | "special" | "settled";
  answer(answers: Uint8Array): void;
  specials(): Uint8Array;
  kept(id: Uint8Array, kind: SpecialFile, problem?: Uint8Array): void;
  judge(id: Uint8Array, kind: SpecialFile, blob: Uint8Array): string | null;
  refusal(): string | null;
  checked(): Uint8Array;
  parentCount(): number;
  parents(start: number, limit: number): Uint8Array;
  reached(ids: Uint8Array): Uint8Array;
  forget(): void;
  work(): number;
  close(): void;
}

/** A check that holds at most `limits.maxBytes` of its own. */
export type NewCheck = (limits: { maxBytes: number }) => Check;

/** What a binding's check threw: never the storage's error, which is thrown as it is. */
class CheckFailed extends Error {
  constructor(readonly error: Error) {
    super(error.message, { cause: error });
  }
}

/** `check`, each of its calls' errors a CheckFailed. */
function guarded(check: Check): Check {
  const call = <T>(f: () => T): T => {
    try {
      return f();
    } catch (e) {
      throw new CheckFailed(e instanceof Error ? e : new Error(String(e)));
    }
  };

  return {
    root: (id, mustBe) => call(() => check.root(id, mustBe)),
    step: (maxIds) => call(() => check.step(maxIds)),
    answer: (answers) => call(() => check.answer(answers)),
    specials: () => call(() => check.specials()),
    kept: (id, kind, problem) => call(() => check.kept(id, kind, problem)),
    judge: (id, kind, blob) => call(() => check.judge(id, kind, blob)),
    refusal: () => call(() => check.refusal()),
    checked: () => call(() => check.checked()),
    parentCount: () => call(() => check.parentCount()),
    parents: (start, limit) => call(() => check.parents(start, limit)),
    reached: (ids) => call(() => check.reached(ids)),
    forget: () => call(() => check.forget()),
    work: () => call(() => check.work()),
    close: () => call(() => check.close()),
  };
}

/** The special files a check handed out: each blob and name, in the order handed out. */
function specialsOf(packedFiles: Uint8Array): { oid: string; kind: SpecialFile }[] {
  const text = Buffer.from(packedFiles.buffer, packedFiles.byteOffset, packedFiles.byteLength).toString("latin1");
  const out: { oid: string; kind: SpecialFile }[] = [];

  for (let at = 0; at < text.length; at += 41) out.push({ oid: text.slice(at, at + 40), kind: text[at + 40] === "m" ? "gitmodules" : "gitattributes" });

  return out;
}

/** Reads the settled root's parent rows a SQL statement at a time while the check is still open. */
function* parentPages(check: Check, count: number): Generator<[string, string][]> {
  for (let start = 0; start < count; start += READ_BATCH) {
    const ids = unpacked(check.parents(start, READ_BATCH));
    const rows: [string, string][] = [];

    for (let i = 0; i < ids.length; i += 2) {
      const oid = ids[i]!;
      const parent = ids[i + 1]!;

      rows.push([oid, oid === parent ? "" : parent]);
    }

    yield rows;
  }
}

/**
 * One root through the Rust's check, driven as `walk::Check`'s module doc says: a step of up to
 * READ_BATCH ids; the push's own objects answered at once (a body charged first); the rest held back
 * until the step says `wait`, then looked up READ_BATCH at a time and answered, the bodies
 * answered as they come, at most RUN_BYTES of records a call (`Answers`); the special files
 * answered from the verdicts kept, or their bytes. What the check says to keep is written once the
 * root is settled, and not for a check that failed.
 */
async function rustCheck(check: Check, store: CheckStore, root: Want, old: string | null): Promise<Checked> {
  check.root(packed([root.oid]), root.type ?? undefined);

  // One per root: its buffer grows to what a step's records need, up to RUN_BYTES.
  const answers = new Answers(check);
  const held: string[] = [];
  const keep: [string, SpecialFile, string | null][] = [];

  for (let ask = check.step(READ_BATCH); ask !== "settled"; ask = check.step(READ_BATCH)) {
    if (ask instanceof Uint8Array) {
      for (const oid of unpacked(ask)) {
        const p = store.pushed(oid);

        // Not pushed, or pushed but its body didn't fit in memory: looked up when the walk waits.
        if (!p || (p.type !== "blob" && !p.data)) held.push(oid);
        else if (!p.data) answers.blob(oid);
        else {
          store.charge(p.data.length);
          answers.body(oid, p.type, p.data);
        }
      }

      answers.end();
      continue;
    }

    if (ask === "wait") {
      for (const part of chunks(held.splice(0), READ_BATCH)) {
        const found = new Map((await store.lookUp(part)).map((s) => [s.oid, s]));
        const bodies: Sized[] = [];

        for (const oid of part) {
          const s = found.get(oid);

          if (!s) answers.missing(oid);
          else if (!s.quarantined) answers.whole(oid, s.type);
          else if (s.type === "blob") answers.blob(oid);
          else bodies.push(s);
        }

        const read = new Set<string>();

        for await (const o of store.bodies(bodies)) {
          answers.body(o.oid, o.type, o.data);
          read.add(o.oid);
        }

        // One gone between the lookup and its reading: nothing below it was read, so it is missing.
        for (const s of bodies) if (!read.has(s.oid)) answers.missing(s.oid);

        answers.end();
      }

      continue;
    }

    const files = specialsOf(check.specials());
    const kept = await store.verdicts([...new Set(files.map((f) => f.oid))]);
    // The bytes of the last blob read, read once for both its names, which come one after another.
    let read: { oid: string; data: Buffer | null } | undefined;

    for (const f of files) {
      const verdict = kept.get(`${f.oid} ${f.kind}`);
      const id = packed([f.oid]);

      if (verdict !== undefined) {
        check.kept(id, f.kind, verdict === null ? undefined : Buffer.from(verdict, "utf8"));
        continue;
      }

      if (read?.oid !== f.oid) read = { oid: f.oid, data: await store.blob(f.oid) };

      // The walk found it there, in this transaction.
      if (read.data === null) throw new Error(`${f.oid}: a special file's blob the check found is not stored`);

      keep.push([f.oid, f.kind, check.judge(id, f.kind, read.data)]);
    }
  }

  const refusal = check.refusal();

  let checked: Checked;

  if (refusal === null) {
    const count = check.parentCount();

    store.charge(count * PARENT_ROW_BYTES);
    checked = {
      ok: true,
      checked: unpacked(check.checked()),
      parents: parentPages(check, count),
      oldReached: old === null || check.reached(packed([old]))[0] === 1,
    };
  } else {
    checked = { ok: false, reason: refusal };
  }

  // Only once every call into the check has returned: a check that failed keeps nothing.
  for (const [oid, kind, problem] of keep) await store.keep(oid, kind, problem);

  return checked;
}

/** The code of an error a binding's check threw, or none. */
const codeOf = (e: Error) => ("code" in e ? String(e.code) : "none");

/**
 * The Rust's checks of one call: one `CheckWalk`, made at the first root and kept while no root
 * fails it. A root past the check's memory (`walk.too_large`) or past the meter is refused with the
 * limit's text: past the meter the graph is forgotten and the check goes on; past its own limit, as
 * for any other error the check throws (which refuses the move with its code), the check is closed
 * and a new one made for the next root; an error of the storage is thrown as it is, and fails the
 * call. `counted` is told each check's work as it is closed.
 */
export function rustChecks(newCheck: NewCheck, counted: (work: number) => void, maxBytes = CHECK_BYTES): NewChecks {
  return () => {
    let check: Check | undefined;

    /** Closes the check, its work counted first; the next root makes another. */
    const closed = () => {
      const c = check;

      check = undefined;

      if (!c) return;

      try {
        counted(c.work());
      } finally {
        c.close();
      }
    };

    return {
      async check(store, root, old) {
        check ??= guarded(newCheck({ maxBytes }));

        try {
          return await rustCheck(check, store, root, old);
        } catch (e) {
          if (e instanceof LimitError) {
            // The meter ran out: the check is whole, and forgets what it met.
            check.forget();

            return { ok: false, reason: e.message };
          }

          if (!(e instanceof CheckFailed)) throw e;

          // A check that threw is broken: closed, and the next root has a new one. One that
          // panicked throws at its closing too: the error that came first stands, and refuses
          // this move alone.
          try {
            closed();
          } catch {
            // Nothing more to do with it.
          }

          return e.error instanceof LimitError ? { ok: false, reason: e.error.message } : { ok: false, reason: `the check could not finish (${codeOf(e.error)})` };
        }
      },
      forget: () => {
        check?.forget();
      },
      close: closed,
    };
  };
}

/** The work of every push check this process has closed, which V8 cannot see. */
let checkedWork = 0;

/** What the push checks have done so far in this process (`walk::Check::work`). */
export const checkWork = () => checkedWork;

/** A push's checks before its refs move. */
export const checks: NewChecks = rustChecks(checksOf(addon), (work) => {
  checkedWork += work;
});
