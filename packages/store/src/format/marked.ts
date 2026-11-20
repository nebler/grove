// What garbage collection keeps: a walk from every ref over every commit, tree and tag, and then a
// verdict on each stored object, a page at a time, as gc.ts pages through the tables. Two
// implementations, which switch/mark.ts chooses between: the TypeScript's (`tsMark`, `pointsAt` and
// `reachable` moved here from gc.ts as they were), and a driver of the Rust's walk (`rustMark`, the
// core's `walk::Reach` over everything through a binding's `ReachWalk`, whose `mark` is the core's
// verdict), which reads what `reachable` reads, with the same queries. Nothing here imports a
// binding: the switch hands the driver its walks. gc holds the repository's lock alone while it
// marks, so the database the walk read is the one the verdicts are asked of.
import type { Db } from "../db.js";
import { READ_BATCH, chunks } from "../sql.js";
import { type ObjectType, SUBMODULE_MODE, TREE_MODE, parseCommit, rawEntries, tagTarget } from "./objects.js";
import { Answers, type NewWalk, packed, unpacked } from "./reached.js";
import { decompress } from "./zlib.js";

/**
 * What gc does with a stored row: keeps it (`live`, and takes it out of quarantine if it is
 * there), deletes it (`dead`), or, where two markings disagree under GROVE_FORMAT=both, leaves it
 * as it is (`kept`): neither deleted nor taken out of quarantine.
 */
export type Verdict = "live" | "dead" | "kept";

/** A stored object, as gc pages through the objects table. */
export interface Stored {
  oid: string;
  type: ObjectType;
}

/** What a marking says of the stored rows, once its walk from the refs is done. */
export interface Marking {
  /** The verdict on each of a page of stored objects, in its order. */
  objects(page: Stored[]): Verdict[];
  /** The verdict on each of a page of ids with no type (the deltas' and the quarantine's), in its order: live where the walk reached the id. */
  ids(oids: string[]): Verdict[];
  /** Frees what the marking holds. */
  close(): void;
}

/** A marking of what `roots`, the refs' ids, reach in the database. */
export type Mark = (d: Db, roots: string[]) => Promise<Marking>;

/**
 * The most memory the Rust's walk of one gc may hold of its own: its ids met, its levels and its
 * scratch space, 24 to 36 bytes an id (about 7 to 10 million objects). Past it gc refuses: it
 * writes nothing, and the repository needs a gc as much as it did (gc.ts). The TypeScript's walk
 * has no bound of its own.
 */
export const GC_WALK_BYTES = 256 << 20;

/** Refs one call of the walk takes: a page of gc's refs. */
const REF_PAGE = 2000;

/** The objects a commit, tag or tree names. A tree's blobs go straight into `seen`: they are never read. */
function pointsAt(type: ObjectType, data: Buffer, seen: Set<string>): string[] {
  if (type === "commit") {
    const c = parseCommit(data);

    return [c.tree, ...c.parents];
  }

  if (type === "tag") {
    const target = tagTarget(data);

    return target ? [target] : [];
  }

  if (type !== "tree") return [];

  const next: string[] = [];

  for (const e of rawEntries(data)) {
    if (e.mode === TREE_MODE) next.push(e.oid);
    else if (e.mode !== SUBMODULE_MODE) seen.add(e.oid);
  }

  return next;
}

/** Every object `roots` reach: commits, tags, trees, and the blobs the trees name (never read). */
async function reachable(d: Db, roots: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  let frontier = roots;

  while (frontier.length) {
    const next: string[] = [];

    for (const part of chunks([...new Set(frontier)].filter((o) => !seen.has(o)), READ_BATCH)) {
      const found = await d.lookUp(part);

      for (const s of found) seen.add(s.oid);

      for await (const o of d.objects(found.filter((s) => s.type !== "blob"))) {
        // A loop, not push(...): a tree's entries can outnumber what a call takes as arguments.
        for (const n of pointsAt(o.type, decompress(o.z, o.size), seen)) next.push(n);
      }
    }

    frontier = next;
  }

  return seen;
}

/** The TypeScript's marking: what `reachable` reaches is live, every other row dead. */
export const tsMark: Mark = async (d, roots) => {
  const live = await reachable(d, roots);
  const of = (oid: string): Verdict => (live.has(oid) ? "live" : "dead");

  return {
    objects: (page) => page.map((o) => of(o.oid)),
    ids: (oids) => oids.map(of),
    close: () => live.clear(),
  };
};

/**
 * Runs every one of `closes`, whatever each throws, then throws the first error one threw: a
 * marking that fails to free its walk never keeps the next from being freed.
 */
export function closeAll(closes: (() => void)[]): void {
  let failed: { error: unknown } | undefined;

  for (const close of closes) {
    try {
      close();
    } catch (error) {
      failed ??= { error };
    }
  }

  if (failed) throw failed.error;
}

/**
 * Runs every one of `closes`, whatever each throws, for a caller that throws the error that stopped
 * the marking next: what a close throws never hides it.
 */
export function closeAfterError(closes: (() => void)[]): void {
  try {
    closeAll(closes);
  } catch {
    // The caller's error, which came first, stands.
  }
}

/** A stored object to mark, as index.d.ts packs it: its id and its type's byte. */
const BYTE: Record<ObjectType, string> = { commit: "c", tree: "r", tag: "t", blob: "b" };

/**
 * The verdicts `mark` and `reached` give, a byte an object: 1 to keep it, 0 to delete it. Any
 * other answer, or one of another length, is thrown, never read as dead.
 */
function verdictsOf(flags: Uint8Array, count: number): Verdict[] {
  if (flags.length !== count) throw new Error(`the walk gave ${flags.length} verdicts for ${count} objects`);

  return Array.from(flags, (flag) => {
    if (flag === 1) return "live";

    if (flag === 0) return "dead";

    throw new Error(`the walk gave a verdict of ${flag}`);
  });
}

/**
 * gc's marking through the Rust's walk over everything, driven as `walk::Reach`'s module doc says,
 * reading what `reachable` reads: the refs' ids a page at a time; then a step of READ_BATCH ids,
 * looked up by `lookUp`, as `reachable` looks them up (every type, unmetered: gc is the store's own
 * job), the blobs answered as there and not read, the bodies of the rest read by `d.objects` and
 * answered as they come (`Answers`, at most RUN_BYTES of records a call), and every id the query
 * did not return, or `d.objects` left out, answered missing. Then each page's verdicts are the
 * core's (`mark`, `reached`). Any error of the walk's, a body it cannot read or memory past
 * `maxBytes`, is thrown, and so is a stored commit, tree or tag that trees name only as a file
 * (`walk.unfollowed`), which `mark` refuses: gc then deletes nothing. `counted` is told the walk's
 * work, its verdicts included, as the marking is closed.
 */
export function rustMark(newWalk: NewWalk, counted: (work: number) => void, maxBytes = GC_WALK_BYTES): Mark {
  return async (d, roots) => {
    const walk = newWalk({ maxBytes }, packed([]), "everything");

    try {
      for (const page of chunks(roots, REF_PAGE)) walk.tips(packed(page));

      const answers = new Answers(walk);

      for (let ask = walk.step(READ_BATCH); ask !== "done"; ask = walk.step(READ_BATCH)) {
        // Every id handed out is answered before the next step, so the walk never waits.
        if (ask === "wait") throw new Error("the walk waits for an answer, though every id it handed out was answered");

        const ids = unpacked(ask);
        const found = await d.lookUp(ids);
        const answered = new Set<string>();

        for (const s of found) {
          if (s.type !== "blob") continue;

          answers.blob(s.oid);
          answered.add(s.oid);
        }

        for await (const o of d.objects(found.filter((s) => s.type !== "blob"))) {
          answers.body(o.oid, o.type, decompress(o.z, o.size));
          answered.add(o.oid);
        }

        for (const id of ids) if (!answered.has(id)) answers.missing(id);

        answers.end();
      }
    } catch (e) {
      closeAfterError([() => walk.close()]);
      throw e;
    }

    return {
      objects: (page) => verdictsOf(walk.mark(Buffer.from(page.map((o) => `${o.oid}${BYTE[o.type]}`).join(""), "latin1")), page.length),
      ids: (oids) => verdictsOf(walk.reached(packed(oids)), oids.length),
      // The work read last, once gc has asked every page: the core counts each verdict too.
      close: () => closeAll([() => counted(walk.work()), () => walk.close()]),
    };
  };
}
