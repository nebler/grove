// The check before a ref moves: whether everything its new target reaches is there, of the type
// whatever names it says, and well formed by git's strict checks, its .gitmodules and
// .gitattributes too. Two implementations, which switch/check.ts chooses between: the TypeScript's
// (`tsChecks`, moved here from connected.ts as it was: `walkGraph`, `visit`, `settle`,
// `nameProblem` and `checkSpecial`), and a driver of the Rust's (`rustChecks`, the core's
// `walk::Check` through a binding's `CheckWalk`), which issues the same reads in the same order
// and charges the same meter in the same order. Both ask connected.ts's storage (`CheckStore`) for
// what they read and keep; nothing here imports a binding: the switch hands the driver its checks.
//
// New objects wait in quarantine until a ref move checks them. An object out of quarantine was
// found whole by an earlier move, so the walk stops there, as git's stops at what the refs reach.
// The moves of one call share one graph (`Checks`): each object is walked once, however many
// moves name it, and every body walked is charged to the request's meter. A blob a new tree names
// .gitmodules or .gitattributes is checked as that file, new or not, as git's fsck_finish does
// (one blob can have both names), and its verdict is kept, so each blob is parsed as each kind
// once in its life.
import type { Sized } from "../db.js";
import { LimitError } from "../errors.js";
import type { Allowance } from "../meter.js";
import { READ_BATCH, chunks } from "../sql.js";
import { fsckObject, specialFiles } from "./fsck.js";
import { type SpecialFile, specialFileProblem } from "./gitmodules.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseTag, rawEntries } from "./objects.js";
import { Answers, packed, unpacked } from "./reached.js";
import type { Mode } from "./switch.js";

export interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

/** What a move's check found: whole, with what leaves quarantine with the move and whether the ref's old target is still reached; or the reason it is refused. */
export type Checked = { ok: true; checked: string[]; oldReached: boolean } | { ok: false; reason: string };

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
  /** What the request's meter has left. */
  left(): Allowance;
  /** This store on a meter of its own, of the request's limits and what it has left now, that keeps nothing: for GROVE_FORMAT=both's TypeScript check, which runs first. */
  aside(): CheckStore;
}

/** The checks of one `moveRefs` call, one root after another on one graph. */
export interface Checks {
  /** Whose checks these are: the store keeps verdicts on special files for one mode's checks alone (connected.ts). */
  readonly mode: Mode;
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
 * The most memory the Rust's check of one call may hold of its own: every object its roots meet,
 * what each names, and its scratch. 15.6 MiB held a push of 100,001 objects and 1,001,000 names
 * (crates/format/src/walk/check.rs), so this is about four times that. A check past it refuses the
 * move with the limit's text and is closed, its graph with it, where a spent meter forgets the
 * graph of a check that goes on. The TypeScript's has no
 * bound of its own but the meter's bytes.
 */
export const CHECK_BYTES = 64 << 20;

/** The TypeScript's verdict on a graph: `checked`, the quarantined objects found whole, which leave quarantine with the move; `reached`, every object the walk met. */
export type Connectivity = { ok: true; checked: string[]; reached: ReadonlySet<string> } | { ok: false; reason: string };

/** The objects a well-formed commit, tree or tag names: what a clone needs beside it. */
function* namesIn(type: ObjectType, data: Buffer): Generator<Want> {
  if (type === "commit") {
    const c = parseCommit(data);

    yield { oid: c.tree, type: "tree" };

    for (const p of c.parents) yield { oid: p, type: "commit" };
  } else if (type === "tag") {
    const t = parseTag(data);

    if (t) yield { oid: t.object, type: t.type };
  } else if (type === "tree") {
    // A submodule names a commit of another repository.
    for (const e of rawEntries(data)) if (e.mode !== SUBMODULE_MODE) yield { oid: e.oid, type: e.mode === TREE_MODE ? "tree" : "blob" };
  }
}

/**
 * Checks each special file's blob as each name it has: the problem of each `oid kind` that has
 * one. A kept verdict is used as it is; a blob not checked before is read (charged) and its
 * verdict kept. One blob at a time: each is at most a file's limit. A blob that is not there has
 * no verdict, and none is kept: the walk refuses the root that names it as missing, and a later
 * push that brings the blob must find it unjudged (kept as "no problem", read as an empty file,
 * a bad .gitmodules pushed in two steps, its tree first and its blob after, passed unread).
 */
async function checkSpecial(store: CheckStore, special: Map<string, Set<SpecialFile>>): Promise<Map<string, string>> {
  const kept = await store.verdicts([...special.keys()]);
  const problems = new Map<string, string>();

  for (const [oid, kinds] of special) {
    // Not read yet (undefined), or not there (null).
    let data: Buffer | null | undefined;

    for (const kind of kinds) {
      let problem = kept.get(`${oid} ${kind}`);

      if (problem === undefined) {
        if (data === undefined) data = await store.blob(oid);

        if (data === null) break;

        problem = specialFileProblem(kind, data);
        await store.keep(oid, kind, problem);
      }

      if (problem !== null) problems.set(`${oid} ${kind}`, `blob ${oid}: ${problem}`);
    }
  }

  return problems;
}

// Most objects name nothing (blobs, and what the walk stops at): they share one empty list, never written.
const NONE: never[] = [];

/** An object a walk named. */
interface Node {
  oid: string;
  /** Undefined until it is found, and for good once the walk that met it found it isn't stored. */
  type?: ObjectType;
  /** In quarantine, and not yet taken out by a move of this call. */
  quarantined: boolean;
  /** Each object it names (an index in the graph), with the type the name says; one shared empty list until it is visited. */
  names: number[];
  named: (ObjectType | null)[];
  /** Its special files (a tree's), as `oid kind`. */
  special?: string[];
  /** null once found whole, why once found broken. */
  verdict?: string | null;
  met: boolean;
  /** While `settle` is below it, and how far it got through its names. */
  open: boolean;
  next: number;
}

/**
 * What the checks of one `moveRefs` call learned: every object their walks met, what each names,
 * and whether it is whole. A later move's walk stops at what an earlier one met, so the work of
 * all of a call's checks is that of one walk over what they reach.
 */
export class Graph {
  readonly index = new Map<string, number>();
  readonly nodes: Node[] = [];

  nodeOf(oid: string): number {
    let i = this.index.get(oid);

    if (i === undefined) {
      i = this.nodes.push({ oid, quarantined: false, names: NONE, named: NONE, met: false, open: false, next: 0 }) - 1;
      this.index.set(oid, i);
    }

    return i;
  }

  at(i: number): Node {
    const n = this.nodes[i];

    if (!n) throw new Error(`no node ${i}`);

    return n;
  }

  /** Forgets everything: after a walk stopped half-way (a spent meter), what it met is unsettled. */
  clear() {
    this.index.clear();
    this.nodes.length = 0;
  }
}

/** Why naming `c` as `type` is wrong: missing, or of another type; null if it isn't. */
function nameProblem(c: Node, type: ObjectType | null): string | null {
  if (c.type === undefined) return `missing ${type ?? "object"} ${c.oid}`;

  return type !== null && c.type !== type ? `${c.oid} is a ${c.type}, not a ${type}` : null;
}

/**
 * Walks what `roots` reach through quarantined objects, breadth first: through the push's own
 * objects in memory as far as they go, the rest read a level at a time. Ok, with the quarantined
 * objects found whole, or the first missing, mistyped or malformed object, or a spent meter.
 * `graph` holds what earlier moves of the same call met.
 */
export async function tsCheckConnected(store: CheckStore, roots: Want[], graph = new Graph()): Promise<Connectivity> {
  try {
    await walkGraph(store, graph, roots.map((r) => r.oid));
  } catch (e) {
    if (!(e instanceof LimitError)) throw e;

    graph.clear();

    return { ok: false, reason: e.message };
  }

  for (const r of roots) {
    const n = graph.at(graph.nodeOf(r.oid));
    const reason = nameProblem(n, r.type) ?? n.verdict ?? null;

    if (reason !== null) return { ok: false, reason };
  }

  // Whole: what leaves quarantine with the move, and what the walk met on the way.
  const checked: string[] = [];
  const reached = new Set<string>();
  const stack = roots.map((r) => graph.nodeOf(r.oid));

  for (let i = stack.pop(); i !== undefined; i = stack.pop()) {
    const n = graph.at(i);

    if (reached.has(n.oid)) continue;

    reached.add(n.oid);

    if (!n.quarantined) continue;

    n.quarantined = false;
    checked.push(n.oid);

    for (const c of n.names) stack.push(c);
  }

  return { ok: true, checked, reached };
}

/** Meets what `roots` reach that `graph` hasn't met, then settles whether each is whole. */
async function walkGraph(store: CheckStore, graph: Graph, roots: string[]) {
  const from = graph.nodes.length;
  // Each special file's blob, with every name it has.
  const special = new Map<string, Set<SpecialFile>>();

  /** Checks a commit, tree or tag on its own and notes what it names, each name going to `meet`. */
  const visit = (n: Node, type: ObjectType, data: Buffer, meet: (i: number) => void) => {
    const problem = fsckObject(type, data);

    if (problem !== null) {
      n.verdict = `${type} ${n.oid}: ${problem}`;

      return;
    }

    if (type === "tree") {
      for (const f of specialFiles(data)) {
        special.set(f.oid, (special.get(f.oid) ?? new Set()).add(f.kind));
        (n.special ??= []).push(`${f.oid} ${f.kind}`);
      }
    }

    n.names = [];
    n.named = [];

    for (const w of namesIn(type, data)) {
      const c = graph.nodeOf(w.oid);

      n.names.push(c);
      n.named.push(w.type);
      meet(c);
    }
  };

  let level = roots.map((oid) => graph.nodeOf(oid));

  while (level.length) {
    // The push's own objects first, as deep as they go in memory; what they name outside them
    // waits for this level's queries.
    const stack = level;
    const toRead: number[] = [];
    const next: number[] = [];

    for (let i = stack.pop(); i !== undefined; i = stack.pop()) {
      const n = graph.at(i);

      if (n.met) continue;

      n.met = true;

      const p = store.pushed(n.oid);

      // Not pushed, or pushed but its body didn't fit in memory: read it back.
      if (!p || (p.type !== "blob" && !p.data)) {
        toRead.push(i);
        continue;
      }

      n.type = p.type;
      n.quarantined = true;

      if (!p.data) n.verdict = null; // a blob is whole by itself
      else {
        // Work as a body read back is: charged.
        store.charge(p.data.length);
        visit(n, p.type, p.data, (c) => stack.push(c));
      }
    }

    for (const part of chunks(toRead, READ_BATCH)) {
      const found = new Map((await store.lookUp(part.map((i) => graph.at(i).oid))).map((s) => [s.oid, s]));
      const bodies: Sized[] = [];

      for (const i of part) {
        const n = graph.at(i);
        const s = found.get(n.oid);

        // Not stored: whatever names it is broken.
        if (!s) continue;

        n.type = s.type;
        n.quarantined = s.quarantined;

        if (s.type !== "blob" && s.quarantined) bodies.push(s);
        else n.verdict = null;
      }

      for await (const o of store.bodies(bodies)) visit(graph.at(graph.nodeOf(o.oid)), o.type, o.data, (c) => next.push(c));
    }

    level = next;
  }

  const fresh = graph.nodes.slice(from);
  const problems = await checkSpecial(store, special);

  for (const n of fresh) {
    const why = n.special?.map((k) => problems.get(k)).find((p) => p !== undefined);

    if (why !== undefined) n.verdict ??= why;
  }

  /** Settles whether `start` and what is below it are whole, children first, without recursion: a history can be deep. */
  const settle = (start: number) => {
    const stack = [start];

    for (let i = stack.at(-1); i !== undefined; i = stack.at(-1)) {
      const n = graph.at(i);

      if (n.verdict !== undefined || n.type === undefined) {
        n.open = false;
        stack.pop();
        continue;
      }

      n.open = true;

      const c = n.names[n.next];

      if (c === undefined) {
        n.verdict = null;
        continue;
      }

      const child = graph.at(c);
      const why = nameProblem(child, n.named[n.next] ?? null);

      // A child still open would be a cycle, which hashing rules out: it counts as whole here.
      if (why === null && child.verdict === undefined && child.type !== undefined && !child.open) {
        stack.push(c);
        continue;
      }

      n.next++;

      const verdict = why ?? child.verdict ?? null;

      if (verdict !== null) n.verdict = verdict;
    }
  };

  for (let i = from; i < graph.nodes.length; i++) settle(i);
}

/** The TypeScript's checks of one call: `tsCheckConnected` on one Graph. */
export function tsChecks(): Checks {
  const graph = new Graph();

  return {
    mode: "ts",
    async check(store, root, old) {
      const r = await tsCheckConnected(store, [root], graph);

      if (!r.ok) return r;

      return { ok: true, checked: r.checked, oldReached: old === null || r.reached.has(old) };
    },
    forget: () => graph.clear(),
    close: () => graph.clear(),
  };
}

/**
 * A binding's `CheckWalk`, as the switch hands it: its errors already the store's (a limit a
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

/**
 * One root through the Rust's check, driven as `walk::Check`'s module doc says, so that it reads
 * what `walkGraph` reads, in the same order, and charges the same meter in the same order: a step
 * of one id at a time; the push's own objects answered at once (a body charged first); the rest
 * held back until the step says `wait`, then looked up READ_BATCH at a time and answered, the
 * bodies read as `walkGraph` reads them and answered as they come, at most RUN_BYTES of records a
 * call (`Answers`); the special files answered from the verdicts kept, or their bytes. What the
 * check says to keep is written once the root is settled, and not for a check that failed.
 */
async function rustCheck(check: Check, store: CheckStore, root: Want, old: string | null): Promise<Checked> {
  check.root(packed([root.oid]), root.type ?? undefined);

  // One per root: its buffer grows to what a step's records need, up to RUN_BYTES.
  const answers = new Answers(check);
  const held: string[] = [];
  const keep: [string, SpecialFile, string | null][] = [];

  for (let ask = check.step(1); ask !== "settled"; ask = check.step(1)) {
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

  const checked: Checked =
    refusal === null ? { ok: true, checked: unpacked(check.checked()), oldReached: old === null || check.reached(packed([old]))[0] === 1 } : { ok: false, reason: refusal };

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
 * and a new one made for the next root; an error of the storage is thrown
 * as it is, and fails the call. `counted` is told each check's work as it is closed.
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
      mode: "rust",
      async check(store, root, old) {
        check ??= guarded(newCheck({ maxBytes }));

        try {
          return await rustCheck(check, store, root, old);
        } catch (e) {
          if (e instanceof LimitError) {
            // The meter ran out: the check is whole, and forgets what it met, as the TypeScript's graph does.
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
