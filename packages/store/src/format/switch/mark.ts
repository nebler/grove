// gc's marking through the switch (driven in marked.ts): under `both`, the stricter of the two.
import { type Mark, type Marking, type Verdict, closeAfterError, closeAll, rustMark, tsMark } from "../marked.js";
import { type Differences, outcome, settled, shown, differences } from "./both.js";
import { started, inForce } from "./mode.js";
import { walksOf } from "./rust.js";

const mode = inForce.mode;
const addon = started.addon;

/** The most ids of each side a difference of gc's marking lists. */
const SHOWN_IDS = 20;

/**
 * The rows one marking keeps that the other deletes, as `bothMark` gathers them: how many, and the
 * first SHOWN_IDS ids met, each once (an object's row and its quarantine's are one id), so that a
 * whole subtree the two disagree on is not held to be shown.
 */
class Keeps {
  rows = 0;
  readonly ids: string[] = [];

  add(oid: string) {
    this.rows += 1;

    if (this.ids.length < SHOWN_IDS && !this.ids.includes(oid)) this.ids.push(oid);
  }

  shown(): string {
    return `keeps ${this.rows} rows the other deletes${this.ids.length ? `, the first ${this.ids.join(" ")}` : ""}`;
  }
}

/**
 * gc's marking under `both`: the Rust marks, then the TypeScript, on the same database, which
 * gc's lock keeps as it is (it holds the lock alone, so no write lands between the two walks and
 * nothing is replayed); then each row's verdict is the two's where they agree, and `kept` where
 * they do not, so that gc deletes only what both call dead and takes out of quarantine only what
 * both call live: for this one call the stricter answer is used, not the Rust's, since it alone
 * deletes. Every row the two disagree on is counted. A marking that throws, as the walk or as a
 * page is asked, is thrown: gc deletes nothing. One gc is one difference at most: where only one
 * side threw as it walked, that; else, once the marking is closed, the rows each kept that the
 * other deletes (`Keeps`), and, where only one side threw as a page was asked, that it threw.
 * Both live sets are held at once until gc's pages are read: the TypeScript's `Set` (about 85
 * bytes an id) beside the Rust's walk (24 to 36), about 120 MB for a million objects.
 */
export function bothMark(ts: Mark, rust: Mark, differences: Differences): Mark {
  return async (d, roots) => {
    const r = await settled(() => rust(d, roots));
    const t = await settled(() => ts(d, roots));

    if (t.threw || r.threw) {
      if (t.threw !== r.threw) differences.add({ call: "mark", kind: "objects", size: roots.length * 40, ts: shown(t, () => "marks"), rust: shown(r, () => "marks") });

      // The one that marked holds its walk: freed before the other's error is thrown.
      const held = [r, t].flatMap((o) => (o.threw ? [] : [() => o.value.close()]));

      closeAfterError(held);

      throw r.threw ? r.error : t.threw ? t.error : new Error("neither threw");
    }

    const [tm, rm] = [t.value, r.value];
    const [tsKeeps, rustKeeps] = [new Keeps(), new Keeps()];
    // What each side came to as a page was asked, where only one threw: said in the gc's one difference.
    let threw: { ts: string; rust: string } | undefined;

    const asked = (oids: string[], call: (m: Marking) => Verdict[]): Verdict[] => {
      const [to, ro] = [outcome(() => call(tm)), outcome(() => call(rm))];

      if (to.threw || ro.threw) {
        if (to.threw !== ro.threw) threw = { ts: shown(to, () => "marks"), rust: shown(ro, () => "marks") };

        throw ro.threw ? ro.error : to.threw ? to.error : new Error("neither threw");
      }

      const [tv, rv] = [to.value, ro.value];

      return oids.map((oid, k) => {
        const [a, b] = [tv[k], rv[k]];

        if (a !== undefined && a === b) return a;

        (a === "live" ? tsKeeps : rustKeeps).add(oid);

        return "kept";
      });
    };

    /** The gc's one difference, if the two came to any. */
    const report = () => {
      const size = (tsKeeps.rows + rustKeeps.rows) * 40;

      if (threw) differences.add({ call: "mark", kind: "objects", size, ts: `${threw.ts}, and until then ${tsKeeps.shown()}`, rust: `${threw.rust}, and until then ${rustKeeps.shown()}` });
      else if (tsKeeps.rows || rustKeeps.rows) differences.add({ call: "mark", kind: "objects", size, ts: tsKeeps.shown(), rust: rustKeeps.shown() });
    };

    return {
      objects: (page) => asked(page.map((o) => o.oid), (m) => m.objects(page)),
      ids: (oids) => asked(oids, (m) => m.ids(oids)),
      close: () => {
        try {
          closeAll([() => rm.close(), () => tm.close()]);
        } finally {
          report();
        }
      },
    };
  };
}

/** The work of every Rust walk of gc's marking this process has finished, which V8 cannot see. */
let marked = 0;

/** What the Rust's walks of gc's marking have done so far in this process (`walk::Reach::work`); 0 under `ts`. */
export const markWork = () => marked;

const countMark = (work: number) => {
  marked += work;
};

/** gc's marking (marked.ts), from the implementation GROVE_FORMAT chose; under `both`, the stricter of the two. */
export const mark: Mark = addon === undefined ? tsMark : mode === "both" ? bothMark(tsMark, rustMark(walksOf(addon), countMark), differences) : rustMark(walksOf(addon), countMark);
