// What a fetch sends, and in what order: the Rust core's selection and plan (`walk::Select`,
// `walk::Plan`, through `addon.ts`), returning the pack's counts before its first entry and its
// entries a part at a time as `send.ts` streams the pack.
import { BASES_BATCH, type Db } from "../db.js";
import { READ_BATCH, chunks } from "../sql.js";
import { addon, selectsOf } from "./addon.js";
import { Answers, packed, unpacked } from "./reached.js";
import { decompress } from "./zlib.js";

/**
 * The most memory the selection and plan of one fetch may hold of their own: the ids met, each
 * one's flags and slots, what is sent, and the plan's records. A fetch past it is refused as a
 * limit, as a fetch's walk past WALK_BYTES is (docs/development.md says what it holds).
 */
export const SELECT_BYTES = 256 << 20;

/** One entry of a fetch's pack: the object, and the base it goes as a delta of, if it does. */
export interface Entry {
  oid: string;
  base: string | undefined;
}

/** A fetch's pack as chosen: its counts, its entries in pack order READ_BATCH at a time, and what frees what holds them, which may be called more than once. */
export interface Planned {
  objects: number;
  deltas: number;
  parts(): Iterable<Entry[]>;
  close(): void;
}

/** The choice of what `wants` reach beyond the `common` commits, and its plan. */
export type Selected = (d: Db, wants: string[], common: string[], opts: { includeTag: boolean; thin: boolean }) => Promise<Planned>;

/** A binding's `SelectWalk` as `addon.ts` wraps it, its errors the store's, with `plan` making its `PlanWalk`. */
export interface SelectWalk {
  step(maxIds: number): "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags" | "wait" | "done";
  ids(): Uint8Array;
  answer(answers: Uint8Array): void;
  page(ids: Uint8Array, last: boolean): void;
  plan(thin: boolean): PlanWalk;
  work(): number;
  close(): void;
}

export interface PlanWalk {
  step(maxIds: number): "bases" | "wait" | "send" | "done";
  ids(): Uint8Array;
  entries(): Uint8Array;
  answer(bases: Uint8Array): void;
  objects(): number;
  deltas(): number;
  work(): number;
  close(): void;
}

export type NewSelect = (limits: { maxBytes: number }, wants: Uint8Array, common: Uint8Array, includeTag: boolean) => SelectWalk;

/** The ids of an expansion handed in one page. */
const PAGE_IDS = 4096;

/** No base, as a plan's records say it. */
const NO_BASE = "0".repeat(40);

/** An id as the parents index may hold it: one a push stored names its parents as its text says. */
const ID = /^[0-9a-f]{40}$/;

/**
 * Answers one ask of the selection (`SelectStep` in the core names each), the bodies in the order
 * `d.objects` yields them, then the rest as there and not read, or missing.
 */
async function answer(d: Db, walk: SelectWalk, ask: "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags", answers: Answers) {
  if (ask === "tagRefs") {
    for await (const page of d.refPages("refs/tags/")) walk.page(packed(page.map((r) => r.oid)), false);

    walk.page(packed([]), true);

    return;
  }

  const ids = unpacked(walk.ids());

  if (ask === "expand") {
    // A row that is not an id (a parent line's text a push stored) names no object: the walk
    // reads each commit's parents itself. One page is held back, so that the last is marked so.
    let held: string[] = [];
    let page: string[] = [];

    for (const row of await d.ancestors(ids)) {
      if (!ID.test(row)) continue;

      page.push(row);

      if (page.length < PAGE_IDS) continue;

      if (held.length) walk.page(packed(held), false);

      [held, page] = [page, []];
    }

    if (page.length && held.length) walk.page(packed(held), false);

    walk.page(packed(page.length ? page : held), true);

    return;
  }

  const found = ask === "commits" ? await d.lookUpOfType(ids, "commit") : ask === "tags" ? await d.lookUpOfType(ids, "tag") : await d.lookUp(ids);
  const read = ask === "trees" ? found.filter((s) => s.type !== "blob") : found.filter((s) => s.type === "commit" || s.type === "tag");
  const answered = new Set<string>();

  for await (const o of d.objects(read)) {
    answers.body(o.oid, o.type, decompress(o.z, o.size));
    answered.add(o.oid);
  }

  for (const s of found) if (!answered.has(s.oid)) answers.unread(s.oid, s.type);

  const there = new Set(found.map((s) => s.oid));

  for (const id of ids) if (!there.has(id)) answers.missing(id);

  answers.end();
}

/** The entries a plan's step handed out: an id and its base, or zeros for none, each. */
function entriesOf(packedEntries: Uint8Array): Entry[] {
  const out: Entry[] = [];

  for (const [oid = "", base = ""] of chunks(unpacked(packedEntries), 2)) out.push({ oid, base: base === NO_BASE ? undefined : base });

  return out;
}

/**
 * A fetch's choice and plan through the Rust's selection and plan. The selection steps READ_BATCH
 * ids at a time, each answered as `answer` says before the next step. Then the plan asks the bases
 * BASES_BATCH ids at a time, and its entries are handed out READ_BATCH at a time as the pack
 * streams, the first step's cut to READ_BATCH. The plan lives until `close`, which the pack's
 * stream calls where it ends, fails or is returned; a fetch that fails before is closed here.
 * `counted` is told the work done once it is closed.
 */
export function rustSelected(newSelect: NewSelect, counted: (work: number) => void, { maxBytes = SELECT_BYTES } = {}): Selected {
  return async (d, wants, common, { includeTag, thin }) => {
    const walk = newSelect({ maxBytes }, packed(wants), packed(common), includeTag);
    // What is to be freed: the selection, then the plan made of it (which takes it), or nothing
    // once closed.
    let open: SelectWalk | PlanWalk | undefined = walk;

    const close = () => {
      const held = open;

      open = undefined;

      if (held === undefined) return;

      try {
        counted(held.work());
      } finally {
        held.close();
      }
    };

    try {
      const answers = new Answers(walk);

      for (let ask = walk.step(READ_BATCH); ask !== "done"; ask = walk.step(READ_BATCH)) {
        // Every id handed out is answered, and every page given, before the next step.
        if (ask === "wait") throw new Error("the selection waits, though everything it asked was answered");

        await answer(d, walk, ask, answers);
      }

      // The selection stays open until its plan exists: a plan that cannot be made leaves it to
      // be closed (the binding throws one away that the plan took, and closing it then succeeds).
      const plan = walk.plan(thin);

      open = plan;

      let first: Entry[] = [];

      for (let ask = plan.step(BASES_BATCH); ask !== "done"; ask = plan.step(BASES_BATCH)) {
        if (ask === "send") {
          first = entriesOf(plan.entries());
          break;
        }

        if (ask === "wait") throw new Error("the plan waits, though every base it asked was answered");

        const ids = unpacked(plan.ids());
        const bases = await d.deltaBases(ids);

        plan.answer(Buffer.from(ids.map((id) => id + (bases.get(id) ?? NO_BASE)).join(""), "latin1"));
      }

      return {
        objects: plan.objects(),
        deltas: plan.deltas(),
        *parts() {
          let held = first;

          for (let ask = plan.step(READ_BATCH); ask !== "done"; ask = plan.step(READ_BATCH)) {
            if (ask !== "send") throw new Error(`the plan asks for ${ask} once made`);

            held.push(...entriesOf(plan.entries()));

            while (held.length >= READ_BATCH) {
              yield held.slice(0, READ_BATCH);
              held = held.slice(READ_BATCH);
            }
          }

          if (held.length) yield held;

          close();
        },
        close,
      };
    } catch (e) {
      close();
      throw e;
    }
  };
}

/** The work of every selection and plan this process has closed, which V8 cannot see. */
let selectedWork = 0;

/** What the fetch selections and plans have done so far in this process (`walk::Plan::work`). */
export const selectWork = () => selectedWork;

/** A fetch's choice and plan. */
export const selected: Selected = rustSelected(selectsOf(addon), (work) => {
  selectedWork += work;
});
