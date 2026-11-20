// A push's check through the switch (driven in checked.ts): under `both`, a ref moves only if both
// say ok and agree.
import { LimitError } from "../../errors.js";
import type { Allowance } from "../../meter.js";
import { type SpecialFile, submoduleInputs } from "../gitmodules.js";
import { type ObjectType, type RawEntry, rawEntries } from "../objects.js";
import { type CheckStore, type Checked, type NewChecks, rustChecks, tsChecks } from "../checked.js";
import { closeAll } from "../marked.js";
import { type Difference, type Differences, settled, differences } from "./both.js";
import { started, inForce } from "./mode.js";
import { checksOf } from "./rust.js";

const mode = inForce.mode;
const addon = started.addon;

/** What a move's check came to, as `both` compares it: the verdict, what leaves quarantine, whether the old target is still reached, and what the meter had left. */
const checkedShown = (c: Checked, left: Allowance) =>
  `${c.ok ? `ok, ${c.checked.length} out of quarantine (${c.checked.join(" ") || "none"}), the old target ${c.oldReached ? "" : "not "}reached` : `refused: ${c.reason}`}, ${left.bytes} bytes, ${left.items} items and ${left.reach} of reach left`;

/**
 * The problems whose TypeScript words name the input at fault after them, and the Rust's do not
 * (the core's `FsckError` stops before the pusher's bytes): each with the type of the object it is
 * found in, what the TypeScript puts between the words and the input, and the inputs of that kind
 * an object holds: a tree's entries' modes or names, a .gitmodules' names or values as git reads
 * them (crates/format/tests/connect_vectors.rs reads the one at the problem's offset; no offset
 * crosses the binding, so each input of the kind is a candidate). A refusal
 * of one of these that differs only so is a change of words, not of verdict (docs/development.md's
 * table of words has a row for each).
 */
const WORDED: [string, ObjectType, string, (object: Buffer) => string[]][] = [
  ["bad mode", "tree", " ", (tree) => entriesOf(tree).map((e) => e.mode)],
  ["bad name", "tree", " ", (tree) => entriesOf(tree).map((e) => `"${e.name.toString("latin1")}"`)],
  ["duplicate entry", "tree", " ", (tree) => entriesOf(tree).map((e) => `"${e.name.toString("latin1")}"`)],
  ["disallowed submodule name", "blob", ": ", (blob) => submoduleInputs(blob, "name")],
  ["disallowed submodule url", "blob", ": ", (blob) => submoduleInputs(blob, "url")],
  ["disallowed submodule path", "blob", ": ", (blob) => submoduleInputs(blob, "path")],
  ["disallowed submodule update setting", "blob", ": ", (blob) => submoduleInputs(blob, "update")],
];

/** A tree's entries, as far as they parse. */
function entriesOf(tree: Buffer): RawEntry[] {
  const out: RawEntry[] = [];

  try {
    for (const e of rawEntries(tree)) out.push(e);
  } catch {
    // A truncated entry ends what can be named.
  }

  return out;
}

/**
 * Of two refusals' texts, which of WORDED's problems they differ in alone; or none. They do where
 * the Rust's is `<type> <id>: <words>` and the TypeScript's is the Rust's, what it puts between,
 * and one of the inputs of that kind `object` (the bytes of the object both name) holds: which may
 * be empty, a submodule of no name. Where the switch has not got the object (null), a difference
 * in text is a difference.
 */
export function wordedAlone(ts: string, rust: string, object: Buffer | null): string | undefined {
  if (object === null) return undefined;

  const named = /^(tree|blob) [0-9a-f]{40}: (.*)$/s.exec(rust);
  const form = WORDED.find(([words, type, between]) => named?.[1] === type && named[2] === words && ts.startsWith(`${rust}${between}`));

  if (form === undefined) return undefined;

  const [words, , between, inputs] = form;

  return inputs(object).includes(ts.slice(rust.length + between.length)) ? words : undefined;
}

/** The id of the object a refusal names (`tree <id>: …`), or null. */
const refusedIn = (reason: string) => /^(?:tree|blob) ([0-9a-f]{40}): /.exec(reason)?.[1] ?? null;

/** The bytes of `oid`, the push's own in memory or read on a meter of their own; null where they cannot be had within it. */
async function objectAt(store: CheckStore, oid: string): Promise<Buffer | null> {
  const pushed = store.pushed(oid)?.data;

  if (pushed !== undefined) return pushed;

  try {
    return await store.aside().blob(oid);
  } catch (e) {
    if (e instanceof LimitError) return null;

    throw e;
  }
}

/** A check's refusal in other words alone, logged with a code of its own: it is no difference, and is not counted with them. */
const wordingLogged = (d: Difference) =>
  process.emitWarning(`${d.call}(${d.kind}, ${d.size} bytes): the TypeScript gives ${d.ts}, the Rust ${d.rust}`, { code: "GROVE_FORMAT_WORDING" });

/** Why a move both checks took is refused where they differ in what it came to (what leaves quarantine, the old target, or a meter). */
const DIFFERED = "the TypeScript's and the Rust's checks differ";

/** A verdict a check would keep on a special file. */
interface KeptVerdict {
  oid: string;
  kind: SpecialFile;
  problem: string | null;
}

/** A store's `keep` that holds each verdict in `into`, by `${oid} ${kind}`, and writes nothing. */
const keepingIn = (into: Map<string, KeptVerdict>) => (oid: string, kind: SpecialFile, problem: string | null) => {
  into.set(`${oid} ${kind}`, { oid, kind, problem });

  return Promise.resolve();
};

/**
 * A push's check under `both`: for each move, the TypeScript checks on a meter of its own, with
 * the request's limits and what it had left (`aside`); then the Rust on the request's meter; each on
 * its own graph of the call. Neither writes a verdict on a special file as it checks: each says what
 * it would keep, and once both have returned, a verdict is kept, in the Rust's words, only where both
 * judged that file alike (both no problem, or both a problem), so that a file the two judge
 * otherwise is never read from a verdict at a later check, but judged again by both. A ref
 * moves only if both say ok and agree on what it came to: for this call, as for gc's marking, the
 * stricter answer is used, not the Rust's, since the walk's verdict is what lets a ref name a graph.
 * Where the two differ in the verdict, the text, what leaves quarantine, whether the old target is
 * reached, or what the meter had left, the difference is counted, the move is refused (with the
 * Rust's text where it refused, the TypeScript's where it alone did, else DIFFERED), and both graphs
 * are forgotten, so that a later move of the call reads again what one of them met and the other
 * did not. Where both refuse, the pusher is told the Rust's text. A refusal that differs
 * only in the input the TypeScript names after the problem (WORDED) is no difference: it is logged
 * with a code of its own, `GROVE_FORMAT_WORDING`, and not counted, and the graphs, which agree, are
 * kept (docs/development.md's table of words). A check that throws (the storage's error, which
 * fails the call) is thrown, the Rust's first.
 */
export function bothChecks(ts: NewChecks, rust: NewChecks, differences: Differences, reworded: (d: Difference) => void = wordingLogged): NewChecks {
  return () => {
    const [tc, rc] = [ts(), rust()];

    return {
      mode: "both",
      async check(store: CheckStore, root, old) {
        // What each would keep, held until both have returned.
        const [tk, rk] = [new Map<string, KeptVerdict>(), new Map<string, KeptVerdict>()];
        const aside = { ...store.aside(), keep: keepingIn(tk) };
        const t = await settled(() => tc.check(aside, root, old));
        const r = await settled(() => rc.check({ ...store, keep: keepingIn(rk) }, root, old));

        if (r.threw) throw r.error;

        if (t.threw) throw t.error;

        // Only a verdict both reached alike is kept, in the Rust's words: one either did not reach,
        // or the other judged otherwise, is judged again by both at the next check.
        for (const [key, v] of rk) {
          const w = tk.get(key);

          if (w !== undefined && (w.problem === null) === (v.problem === null)) await store.keep(v.oid, v.kind, v.problem);
        }

        const [tv, rv] = [t.value, r.value];
        const [ts, rs] = [checkedShown(tv, aside.left()), checkedShown(rv, store.left())];

        if (ts !== rs) {
          const id = !tv.ok && !rv.ok && checkedShown({ ...tv, reason: "" }, aside.left()) === checkedShown({ ...rv, reason: "" }, store.left()) ? refusedIn(rv.reason) : null;
          const words = !tv.ok && !rv.ok && id !== null ? wordedAlone(tv.reason, rv.reason, await objectAt(store, id)) : undefined;
          const d = { call: "check" as const, kind: root.type ?? "object", size: 40, ts, rust: rs };

          // A refusal in other words alone: the two agree, and the graphs are kept.
          if (words !== undefined) reworded(d);
          else {
            differences.add(d);
            tc.forget();
            rc.forget();

            // Any other difference refuses the move: no ref moves, and nothing leaves quarantine.
            return !rv.ok ? rv : !tv.ok ? tv : { ok: false, reason: DIFFERED };
          }
        }

        return rv;
      },
      forget: () => {
        tc.forget();
        rc.forget();
      },
      close: () => closeAll([() => rc.close(), () => tc.close()]),
    };
  };
}

/** The work of every Rust push check this process has closed, which V8 cannot see. */
let checkedWork = 0;

/** What the Rust's push checks have done so far in this process (`walk::Check::work`); 0 under `ts`. */
export const checkWork = () => checkedWork;

const countCheck = (work: number) => {
  checkedWork += work;
};

/** A push's checks before its refs move (checked.ts), from the implementation GROVE_FORMAT chose; under `both`, a ref moves only if both say ok. */
export const checks: NewChecks =
  addon === undefined ? tsChecks : mode === "both" ? bothChecks(tsChecks, rustChecks(checksOf(addon), countCheck), differences) : rustChecks(checksOf(addon), countCheck);
