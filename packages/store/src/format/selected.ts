import { inflateWalkBody } from "../storage.js";
import { ANCESTOR_PAGE_IDS, DELTA_BASE_BATCH_IDS, READ_BATCH_IDS, SELECT_BYTES } from "../limits.js";
import type { Db } from "../db.js";
import { chunks } from "../sql.js";
import { type Addon, addon, asBuffer, selectsOf, withHandle } from "./addon.js";
import { OID_HEX_BYTES, type ObjectType, ZERO, isOid } from "./objects.js";
import { Answers, packIds, unpackIds } from "./walk-wire.js";

export interface Entry {
  oid: string;
  base: string | undefined;
  isBase: boolean;
}

export interface Planned {
  objects: number;
  deltas: number;
  parts(): Iterable<Entry[]>;
  close(): void;
}

export type Selected = (d: Db, wants: string[], common: string[], opts: { includeTag: boolean; thin: boolean }) => Promise<Planned>;

type FullSelect = InstanceType<Addon["SelectWalk"]>;

export type SelectWalk = Pick<FullSelect, "step" | "ids" | "answer" | "page" | "work" | "close"> & {
  plan(thin: boolean): PlanWalk;
};

export type PlanWalk = ReturnType<FullSelect["plan"]>;

export type NewSelect = (limits: { maxBytes: number }, wants: Uint8Array, common: Uint8Array, includeTag: boolean) => SelectWalk;

function* ancestorPages(rows: Iterable<string>): Generator<{ ids: string[]; last: boolean }> {
  let page: string[] = [];

  for (const row of rows) {
    const isParentTextAnOlderStoreKept = !isOid(row);

    if (isParentTextAnOlderStoreKept) continue;

    if (page.length === ANCESTOR_PAGE_IDS) {
      yield { ids: page, last: false };
      page = [];
    }

    page.push(row);
  }

  yield { ids: page, last: true };
}

async function answer(d: Db, walk: SelectWalk, ask: "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags", answers: Answers) {
  if (ask === "tagRefs") {
    for await (const page of d.refPages("refs/tags/")) walk.page(packIds(page.map((r) => r.oid)), false);

    walk.page(packIds([]), true);

    return;
  }

  const ids = unpackIds(walk.ids());

  if (ask === "expand") {
    for (const page of ancestorPages(await d.ancestors(ids))) walk.page(packIds(page.ids), page.last);

    return;
  }

  const found = ask === "commits" ? await d.lookUpOfType(ids, "commit") : ask === "tags" ? await d.lookUpOfType(ids, "tag") : await d.lookUp(ids);
  const read = (type: ObjectType) => type === "commit" || type === "tag" || (ask === "trees" && type === "tree");
  const answered = new Set<string>();

  for await (const o of d.objects(found.filter((s) => read(s.type)))) {
    const { oid, type, data } = inflateWalkBody(o);

    answers.body(oid, type, data);
    answered.add(oid);
  }

  for (const s of found) {
    if (read(s.type)) continue;

    answers.unread(s.oid, s.type);
    answered.add(s.oid);
  }

  for (const id of ids) if (!answered.has(id)) answers.missing(id);

  answers.flush();
}

function entriesOf(packedEntries: Uint8Array): Entry[] {
  const out: Entry[] = [];

  const text = asBuffer(packedEntries).toString("latin1");

  for (let at = 0; at < text.length; at += 2 * OID_HEX_BYTES + 1) {
    const baseAt = at + OID_HEX_BYTES;
    const flagAt = baseAt + OID_HEX_BYTES;
    const base = text.slice(baseAt, flagAt);

    out.push({ oid: text.slice(at, baseAt), base: base === ZERO ? undefined : base, isBase: text[flagAt] === "1" });
  }

  return out;
}

export function rustSelected(newSelect: NewSelect, counted?: (work: number) => void, { maxBytes = SELECT_BYTES } = {}): Selected {
  return async (d, wants, common, { includeTag, thin }) => {
    const walk = newSelect({ maxBytes }, packIds(wants), packIds(common), includeTag);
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
        if (ask === "wait") throw new Error("the selection waits, though everything it asked was answered");

        await answer(d, walk, ask, answers);
      }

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

        plan.answer(Buffer.from(ids.map((id) => id + (bases.get(id) ?? ZERO)).join(""), "latin1"));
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
