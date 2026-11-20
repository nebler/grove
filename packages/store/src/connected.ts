// The check before a ref moves: the graph it will name must be whole and well formed. Every
// object it reaches exists, has the type whatever names it says, and passes git's strict checks
// (format/fsck.ts).
//
// New objects wait in quarantine until a ref move checks them. An object out of quarantine was
// found whole by an earlier move, so the walk stops there, as git's stops at what the refs reach.
// The moves of one call share one graph (`Graph`): each object is walked once, however many
// moves name it, and every body walked is charged to the request's meter.
// A blob a new tree names .gitmodules or .gitattributes is checked as that file, new or not, as
// git's fsck_finish does (one blob can have both names), and its verdict is kept, so each blob is
// parsed as each kind once in its life.
import type { Db, Sized } from "./db.js";
import { LimitError } from "./errors.js";
import type { SpecialFile } from "./format/gitmodules.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, parseTag, rawEntries } from "./format/objects.js";
import { fsckObject, specialFileProblem, specialFiles } from "./format/switch.js";
import { READ_BATCH, chunks, marks } from "./sql.js";
import { inflate } from "./storage.js";

export interface Want {
  oid: string;
  /** The type whatever names it says it is; null for a ref outside refs/heads/. */
  type: ObjectType | null;
}

export type Connectivity =
  /** `checked`: the quarantined objects found whole, which leave quarantine with the move; `reached`: every object the walk met. */
  | { ok: true; checked: string[]; reached: ReadonlySet<string> }
  | { ok: false; reason: string };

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
async function checkSpecial(d: Db, special: Map<string, Set<SpecialFile>>): Promise<Map<string, string>> {
  const kept = await d.verdicts([...special.keys()]);
  const problems = new Map<string, string>();

  for (const [oid, kinds] of special) {
    // Not read yet (undefined), or not there (null).
    let data: Buffer | null | undefined;

    for (const kind of kinds) {
      let problem = kept.get(`${oid} ${kind}`);

      if (problem === undefined) {
        if (data === undefined) data = (await d.object(oid))?.data ?? null;

        if (data === null) break;

        problem = specialFileProblem(kind, data);
        await d.run("INSERT OR REPLACE INTO special (oid, kind, problem) VALUES (?, ?, ?)", oid, kind, problem);
      }

      if (problem !== null) problems.set(`${oid} ${kind}`, `blob ${oid}: ${problem}`);
    }
  }

  return problems;
}

// The most a push keeps in memory of its own commits', trees' and tags' bodies for its check.
// expressjs/express's are about 15 MiB.
const PUSHED_BODY_BYTES = 64 << 20;

/**
 * A push's own objects, as its pack was read: each one's type, and the body of each commit, tree
 * and tag while they fit PUSHED_BODY_BYTES. Each was hashed as it was read, so its id is its
 * content, and stored before any ref moves. The check walks these in memory instead of reading
 * them back. No gc runs while the push holds its share of the lock, so each is still stored when
 * its ref moves.
 */
export class PushedObjects {
  readonly #objects = new Map<string, { type: ObjectType; data?: Buffer }>();
  readonly #most: number;
  #bytes = 0;

  constructor(most = PUSHED_BODY_BYTES) {
    this.#most = most;
  }

  add(oid: string, type: ObjectType, data: Buffer) {
    const keep = type !== "blob" && this.#bytes + data.length <= this.#most;

    if (keep) this.#bytes += data.length;

    // A slice of zlib's output would pin the whole buffer: copied to its size.
    this.#objects.set(oid, keep ? { type, data: Buffer.from(data) } : { type });
  }

  get(oid: string): { type: ObjectType; data?: Buffer } | undefined {
    return this.#objects.get(oid);
  }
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
 * objects (`pushed`) in memory as far as they go, the rest read a level at a time. Ok, with the
 * quarantined objects found whole, or the first missing, mistyped or malformed object, or a spent
 * meter. `graph` holds what earlier moves of the same call met.
 */
export async function checkConnected(d: Db, roots: Want[], pushed?: PushedObjects, graph = new Graph()): Promise<Connectivity> {
  try {
    await walkGraph(d, graph, roots.map((r) => r.oid), pushed);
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
async function walkGraph(d: Db, graph: Graph, roots: string[], pushed: PushedObjects | undefined) {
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

      const p = pushed?.get(n.oid);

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
        d.meter.charge("bytes", p.data.length);
        visit(n, p.type, p.data, (c) => stack.push(c));
      }
    }

    for (const part of chunks(toRead, READ_BATCH)) {
      const found = new Map((await d.lookUpForCheck(part.map((i) => graph.at(i).oid))).map((s) => [s.oid, s]));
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

      for await (const o of d.objects(bodies)) visit(graph.at(graph.nodeOf(o.oid)), o.type, inflate(o), (c) => next.push(c));
    }

    level = next;
  }

  const fresh = graph.nodes.slice(from);
  const problems = await checkSpecial(d, special);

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

/** Takes objects a ref move found whole out of quarantine: from now on fetches and reads by id may name them. */
export async function publish(d: Db, oids: string[]) {
  for (const part of chunks(oids, READ_BATCH)) await d.run(`DELETE FROM quarantine WHERE oid IN (${marks(part.length)})`, ...part);
}
