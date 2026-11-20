// A fetch's choice of what to send and its plan through the switch (driven in selected.ts), and
// `both`'s comparison of the two, whose answer is the Rust's.
import { LimitError } from "../../errors.js";
import { Meter } from "../../meter.js";
import { READ_BATCH, chunks } from "../../sql.js";
import { tsSelected } from "../selection.js";
import { type Entry, type Planned, type Selected, rustSelected } from "../selected.js";
import { type Differences, type Outcome, settled, sha1, shown, differences } from "./both.js";
import { started, inForce } from "./mode.js";
import { selectsOf } from "./rust.js";
import { REPLAY_BYTES } from "./walk.js";

const mode = inForce.mode;
const addon = started.addon;

/**
 * The most ids `both` keeps of a selection to compare: what is selected and what the client has,
 * and the plan's entries, at about 128 bytes of heap a kept id, the bound the fetch's walk keeps
 * its rows to (REPLAY_BYTES). A fetch that selects more is not compared.
 */
export const COMPARED_IDS = REPLAY_BYTES / 128;

/** What a fetch's choice came to, as `both` compares it. */
interface Chose {
  selected: string[];
  known: string[];
  entries: Entry[];
  objects: number;
  deltas: number;
}

/** Ids as a difference shows them: each, up to 20, else their count and the hash of them in order. */
const idsShown = (ids: string[]) => (ids.length <= 20 ? ids.join(" ") || "none" : `${ids.length} ids, sha1 ${sha1(Buffer.from(ids.join(" ")))}`);

const choseShown = (c: Chose) =>
  `${c.objects} objects, ${c.deltas} deltas; selected ${idsShown(c.selected)}; known ${idsShown(c.known)}; entries ${idsShown(c.entries.map((e) => (e.base === undefined ? e.oid : `${e.oid}@${e.base}`)))}`;

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/** Whether two choices agree, compared field by field; the shown text is made only for a difference. */
const agree = (t: Chose, r: Chose) =>
  t.objects === r.objects &&
  t.deltas === r.deltas &&
  sameIds(t.selected, r.selected) &&
  sameIds(t.known, r.known) &&
  t.entries.length === r.entries.length &&
  t.entries.every((e, i) => e.oid === r.entries[i]?.oid && e.base === r.entries[i]?.base);

/** A choice made whole: its selection as sets (sorted) and its entries in order, the plan freed. */
function chose(p: Planned): Chose {
  try {
    return {
      selected: [...(p.selection?.oids ?? [])].toSorted(),
      known: [...(p.selection?.known ?? [])].toSorted(),
      entries: [...p.parts()].flat(),
      objects: p.objects,
      deltas: p.deltas,
    };
  } finally {
    p.close();
  }
}

/**
 * A fetch's choice under `both`: the Rust chooses on the request's meter, and its answer is used
 * (a fetch is not one of the decisions where the stricter answer wins: a wrong one sends what was
 * asked or refuses it, and the client asks again); then the TypeScript chooses on a meter of its
 * own, with what the request's had left before, so that the request is charged once. They must
 * select the same ids and find the same known, as sets, plan the same entries in the same order,
 * each with the same base, and count the same; or both refuse, for a limit or not alike. A
 * selection that would keep more than COMPARED_IDS ids (selected, known and entries) is not compared: the TypeScript does not choose, and
 * one warning says so, with a code of its own (`GROVE_FORMAT_UNCOMPARED`). The database is not
 * replayed, as it is for the fetch's walk: what the two read are objects by id, which cannot
 * change while the fetch holds its share of the lock, and the tag refs, which a push landing
 * between the two could change.
 */
export function bothSelected(ts: Selected, rust: Selected, differences: Differences): Selected {
  return async (d, wants, common, opts) => {
    const own = new Meter({ bytes: d.meter.left("bytes"), items: d.meter.left("items"), reach: d.meter.left("reach") });
    const r = await settled(() => rust(d, wants, common, opts));

    if (!r.threw && r.value.selection === undefined) {
      process.emitWarning(`select(fetch, ${wants.length * 40} bytes): not compared, the Rust's selection holds over ${COMPARED_IDS} ids`, { code: "GROVE_FORMAT_UNCOMPARED" });

      return r.value;
    }

    const rc: Outcome<Chose> = r.threw ? r : { threw: false, value: chose(r.value) };
    const t = await settled(async () => chose(await ts(d.through((sql) => sql, own), wants, common, opts)));
    const limit = (o: Outcome<Chose>) => o.threw && o.error instanceof LimitError;
    const differ = t.threw !== rc.threw || limit(t) !== limit(rc) || (!t.threw && !rc.threw && !agree(t.value, rc.value));

    if (differ) differences.add({ call: "select", kind: "fetch", size: wants.length * 40, ts: shown(t, choseShown), rust: shown(rc, choseShown) });

    if (rc.threw) throw rc.error;

    const { entries, objects, deltas } = rc.value;

    return { objects, deltas, parts: () => chunks(entries, READ_BATCH), close() {} };
  };
}

/** The work of every Rust selection and plan this process has closed, which V8 cannot see. */
let selectedWork = 0;

/** What the Rust's selections and plans have done so far in this process (`walk::Plan::work`); 0 under `ts`. */
export const selectWork = () => selectedWork;

const countSelect = (work: number) => {
  selectedWork += work;
};

/** A fetch's choice and plan (selected.ts), from the implementation GROVE_FORMAT chose. */
export const selected: Selected =
  addon === undefined
    ? tsSelected
    : mode === "both"
      ? bothSelected(tsSelected, rustSelected(selectsOf(addon), countSelect, { keep: true, keepIds: COMPARED_IDS }), differences)
      : rustSelected(selectsOf(addon), countSelect);
