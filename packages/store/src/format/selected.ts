// What a fetch sends, and in what order: the Rust core's selection and plan (`walk::Select`,
// `walk::Plan`, through `addon.ts`), returning the pack's counts before its first entry and its
// entries a part at a time as `send.ts` streams the pack.
import { ANCESTOR_PAGE_IDS, DELTA_BASE_BATCH_IDS, READ_BATCH_IDS, SELECT_BYTES } from "../limits.js";
import { type Db } from "../db.js";
import { chunks } from "../sql.js";
import { type Addon, addon, selectsOf, withHandle } from "./addon.js";
import type { ObjectType } from "./objects.js";
import { Answers, packIds, unpackIds } from "./walk-wire.js";
import { decompress } from "./zlib.js";

/**
 * The most memory the selection and plan of one fetch may hold of their own: the ids met, each
 * one's flags and slots, what is sent, and the plan's records. A fetch past it is refused as a
 * limit, as a fetch's walk past WALK_BYTES is (docs/development.md says what it holds).
 */

/** One entry of a fetch's pack: the object, and the base it goes as a delta of, if it does. */
export interface Entry {
  oid: string;
  base: string | undefined;
}

/** A fetch's pack as chosen: its counts, its entries in pack order READ_BATCH_IDS at a time, and what frees what holds them, which may be called more than once. */
export interface Planned {
  objects: number;
  deltas: number;
  parts(): Iterable<Entry[]>;
  close(): void;
}

/** The choice of what `wants` reach beyond the `common` commits, and its plan. */
export type Selected = (d: Db, wants: string[], common: string[], opts: { includeTag: boolean; thin: boolean }) => Promise<Planned>;

type FullSelect = InstanceType<Addon["SelectWalk"]>;

export type SelectWalk = Pick<FullSelect, "step" | "ids" | "answer" | "page" | "work" | "close"> & {
  plan(thin: boolean): PlanWalk;
};

export type PlanWalk = ReturnType<FullSelect["plan"]>;

export type NewSelect = (limits: { maxBytes: number }, wants: Uint8Array, common: Uint8Array, includeTag: boolean) => SelectWalk;

/** The ids of an expansion handed in one page. */

/** No base, as a plan's records say it. */
const NO_BASE = "0".repeat(40);

/** A parent id in the index, whose older rows may also contain unvalidated parent text. */
const ID = /^[0-9a-f]{40}$/;

/**
 * Answers one ask of the selection (`SelectStep` in the core names each), the bodies in the order
 * `d.objects` yields them, then the rest as there and not read, or missing.
 */
async function answer(d: Db, walk: SelectWalk, ask: "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags", answers: Answers) {
  if (ask === "tagRefs") {
    for await (const page of d.refPages("refs/tags/")) walk.page(packIds(page.map((r) => r.oid)), false);

    walk.page(packIds([]), true);

    return;
  }

  const ids = unpackIds(walk.ids());

  if (ask === "expand") {
    // Older stores may still hold invalid parent rows. The walk reads each commit's parents
    // itself. One page is held back so the last can be marked when it is sent.
    let held: string[] = [];
    let page: string[] = [];

    for (const row of await d.ancestors(ids)) {
      if (!ID.test(row)) continue;

      page.push(row);

      if (page.length < ANCESTOR_PAGE_IDS) continue;

      if (held.length) walk.page(packIds(held), false);

      [held, page] = [page, []];
    }

    if (page.length && held.length) walk.page(packIds(held), false);

    walk.page(packIds(page.length ? page : held), true);

    return;
  }

  const found = ask === "commits" ? await d.lookUpOfType(ids, "commit") : ask === "tags" ? await d.lookUpOfType(ids, "tag") : await d.lookUp(ids);
  const read = (type: ObjectType) => type === "commit" || type === "tag" || (ask === "trees" && type === "tree");
  const answered = new Set<string>();

  for await (const o of d.objects(found.filter((s) => read(s.type)))) {
    answers.body(o.oid, o.type, decompress(o.z, o.size));
    answered.add(o.oid);
  }

  for (const s of found) {
    if (read(s.type)) continue;

    answers.unread(s.oid, s.type);
    answered.add(s.oid);
  }

  for (const id of ids) if (!answered.has(id)) answers.missing(id);

  answers.flush();
}

/** The entries a plan's step handed out: an id and its base, or zeros for none, each. */
function entriesOf(packedEntries: Uint8Array): Entry[] {
  const out: Entry[] = [];

  for (const [oid = "", base = ""] of chunks(unpackIds(packedEntries), 2)) out.push({ oid, base: base === NO_BASE ? undefined : base });

  return out;
}

/** Plans the fetch before writing its header. The pack stream owns the plan after handoff. */
export function rustSelected(newSelect: NewSelect, counted?: (work: number) => void, { maxBytes = SELECT_BYTES } = {}): Selected {
  return async (d, wants, common, { includeTag, thin }) => {
    const walk = newSelect({ maxBytes }, packIds(wants), packIds(common), includeTag);
    // What is to be freed: the selection, then the plan made of it (which takes it), or nothing
    // once closed.
    let open: SelectWalk | PlanWalk | undefined = walk;

    const close = () => {
      const held = open;

      open = undefined;

      if (held === undefined) return;

      try {
        counted?.(held.work());
      } finally {
        held.close();
      }
    };

    return withHandle(close, async (keepOpen) => {
      const answers = new Answers(walk);

      for (let ask = walk.step(READ_BATCH_IDS); ask !== "done"; ask = walk.step(READ_BATCH_IDS)) {
        // Every id handed out is answered, and every page given, before the next step.
        if (ask === "wait") throw new Error("the selection waits, though everything it asked was answered");

        await answer(d, walk, ask, answers);
      }

      // Keep the selection open until its plan exists so a failed handoff still closes it.
      const plan = walk.plan(thin);

      open = plan;

      let first: Entry[] = [];

      for (let ask = plan.step(DELTA_BASE_BATCH_IDS); ask !== "done"; ask = plan.step(DELTA_BASE_BATCH_IDS)) {
        if (ask === "send") {
          first = entriesOf(plan.entries());
          break;
        }

        if (ask === "wait") throw new Error("the plan waits, though every base it asked was answered");

        const ids = unpackIds(plan.ids());
        const bases = await d.deltaBases(ids);

        plan.answer(Buffer.from(ids.map((id) => id + (bases.get(id) ?? NO_BASE)).join(""), "latin1"));
      }

      const planned: Planned = {
        objects: plan.objects(),
        deltas: plan.deltas(),
        *parts() {
          yield* chunks(first, READ_BATCH_IDS);

          for (let ask = plan.step(READ_BATCH_IDS); ask !== "done"; ask = plan.step(READ_BATCH_IDS)) {
            if (ask !== "send") throw new Error(`the plan asks for ${ask} once made`);

            yield entriesOf(plan.entries());
          }

          close();
        },
        close,
      };

      keepOpen();

      return planned;
    });
  };
}

export const selected: Selected = rustSelected(selectsOf(addon));
