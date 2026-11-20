// What a fetch sends, and in what order: the Rust's selection and plan (`walk::Select`,
// `walk::Plan`, through a binding's `SelectWalk` and `PlanWalk`), driven so that each ask is the
// query select.ts's and send.ts's TypeScript makes there (selection.ts, which the switch chooses
// between: switch/select.ts), in the same order, charged to the same meter. send.ts takes either
// as a `Selected`: the pack's counts before its first entry, then its entries a part at a time.
// Nothing here imports a binding: the switch hands the driver its walks.
import type { Db } from "../db.js";
import { READ_BATCH, chunks } from "../sql.js";
import { Answers, packed, unpacked } from "./reached.js";
import { decompress } from "./zlib.js";

/**
 * The most memory the Rust's selection and plan of one fetch may hold of their own: the ids met,
 * each one's flags and slots, what is sent, and the plan's records. A fetch past it is refused as
 * a limit, as a fetch's walk past WALK_BYTES is (docs/development.md says what it holds).
 */
export const SELECT_BYTES = 256 << 20;

/** One entry of a fetch's pack: the object, and the base it goes as a delta of, if it does. */
export interface Entry {
  oid: string;
  base: string | undefined;
}

/** What a fetch sends as `both` compares it: what is selected, and what the client has. */
export interface Selection {
  oids: string[];
  /** Trees and blobs the client has: what a thin pack's deltas may use as bases. */
  known: Set<string>;
}

/**
 * A fetch's pack as chosen: its counts, its entries in pack order READ_BATCH at a time, and what
 * frees what holds them, which may be called more than once. `selection` is kept only where
 * `both` compares it.
 */
export interface Planned {
  objects: number;
  deltas: number;
  selection?: Selection | undefined;
  parts(): Iterable<Entry[]>;
  close(): void;
}

/** The choice of what `wants` reach beyond the `common` commits, and its plan. */
export type Selected = (d: Db, wants: string[], common: string[], opts: { includeTag: boolean; thin: boolean }) => Promise<Planned>;

/** A binding's `SelectWalk` as the switch hands it, its errors the store's, with `plan` making its `PlanWalk`. */
export interface SelectWalk {
  step(maxIds: number): "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags" | "wait" | "done";
  ids(): Uint8Array;
  answer(answers: Uint8Array): void;
  page(ids: Uint8Array, last: boolean): void;
  selected(): Uint8Array;
  known(): Uint8Array;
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

/** Ids db.ts's `deltaBases` names in one query, as `walk::Plan` asks for them. */
const BASES_BATCH = 4096;

/** The ids of an expansion handed in one page. */
const PAGE_IDS = 4096;

/** No base, as a plan's records say it. */
const NO_BASE = "0".repeat(40);

/** An id as the parents index may hold it: one a push stored names its parents as its text says. */
const ID = /^[0-9a-f]{40}$/;

/**
 * Answers one ask of the selection with the lookup select.ts makes for it. `look`: `d.lookUp`,
 * then `d.objects` of the commits and tags found, each answered with its body in the order it
 * yields them, a tree or a blob as there and not read, one `d.objects` no longer yields as not
 * read (which the walk refuses), and an id not found as missing. `trees`: the same, the bodies
 * of every type but blobs read, as `d.eachObject` reads them. `commits` and `tags`: the lookup of
 * those of that type (`d.eachOfType`), the rest missing. `expand`: `d.ancestors`, its rows that
 * are ids, in pages (a row that is not, a parent line's text a push stored, names no object: the
 * walk reads each commit's parents itself). `tagRefs`: `d.refPages("refs/tags/")`, a page each.
 */
async function answer(d: Db, walk: SelectWalk, ask: "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags", answers: Answers) {
  if (ask === "tagRefs") {
    for await (const page of d.refPages("refs/tags/")) walk.page(packed(page.map((r) => r.oid)), false);

    walk.page(packed([]), true);

    return;
  }

  const ids = unpacked(walk.ids());

  if (ask === "expand") {
    const rows = (await d.ancestors(ids)).filter((r) => ID.test(r));
    const pages = [...chunks(rows, PAGE_IDS)];
    const last = pages.pop() ?? [];

    for (const page of pages) walk.page(packed(page), false);

    walk.page(packed(last), true);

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
 * `select` through the Rust's selection and plan, driven as their module docs say. The selection
 * steps READ_BATCH ids at a time, each answered as `answer` says before the next step. Then the
 * plan asks the bases BASES_BATCH ids at a time, as `planPack`'s `d.deltaBases` queries them, and
 * is made with the last; its entries are then handed out READ_BATCH at a time as the pack
 * streams, the first step's (which may hold up to BASES_BATCH) cut to READ_BATCH, so each part is
 * the one `entriesOf` in send.ts reads in a query. The plan lives until `close`, which the pack's
 * stream calls where it ends, fails or is returned; a fetch that fails before is closed here.
 * `counted` is told the work done once it is closed. Where `keep`, the selection is kept for
 * `both` up to `keepIds` ids, and the entries are made at once (none kept past it).
 */
export function rustSelected(newSelect: NewSelect, counted: (work: number) => void, { maxBytes = SELECT_BYTES, keep = false, keepIds = Infinity } = {}): Selected {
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

      let selection: Selection | undefined;

      if (keep) {
        const [selected, known] = [walk.selected(), walk.known()];

        if ((selected.length + known.length) / 40 <= keepIds) selection = { oids: unpacked(selected), known: new Set(unpacked(known)) };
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

      const planned: Planned = {
        objects: plan.objects(),
        deltas: plan.deltas(),
        selection,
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

      if (!keep || selection === undefined) return planned;

      const entries = [...planned.parts()];

      return { ...planned, parts: () => entries };
    } catch (e) {
      close();
      throw e;
    }
  };
}
