// The switch between the TypeScript and the Rust format layer. GROVE_FORMAT, the mode it chooses
// and why are decided in switch/mode.ts, the only module that imports the addon; each call's
// wiring through the switch, and its comparison under `both`, is in a module beside it named for
// what it is about. Everything the store imports of them is exported here, where it always was.
import { LimitError } from "../errors.js";
import { type Allowance, type Counter, Meter } from "../meter.js";
import { type SpecialFile, submoduleInputs } from "./gitmodules.js";
import type { Db } from "../db.js";
import type { Row, Sql, SqlValue } from "../sql.js";
import { type ObjectType, type RawEntry, ZERO, rawEntries } from "./objects.js";
import { DELIM as TS_DELIM, FLUSH as TS_FLUSH, pkt as tsPkt, sideband as tsSideband } from "./pktline.js";
import { type CheckStore, type Checked, type NewChecks, rustChecks, tsChecks } from "./checked.js";
import { type Mark, type Marking, type Verdict, closeAfterError, closeAll, rustMark, tsMark } from "./marked.js";
import { type Reached, rustReached, tsReached } from "./reached.js";
import { validRefName as tsValidRefName } from "./refname.js";
import {
  type AdvertisedRef,
  type FetchV1,
  type FetchV2,
  type Head,
  type Push,
  type PushCommand,
  type RefPrefixes,
  type Service,
  advertisement as tsAdvertisement,
  readFetchV1 as tsReadFetchV1,
  readFetchV2 as tsReadFetchV2,
  readPush as tsReadPush,
} from "./request.js";
import { type Difference, type Differences, type Outcome, outcome, settled, shown, type Comparison, compared, sha1, differences } from "./switch/both.js";
import { type Addon, started, inForce } from "./switch/mode.js";
import { bytesLimit, translated, rustCall, asBuffer, walksOf, checksOf } from "./switch/rust.js";

export type { Call, Difference } from "./switch/both.js";

export { Differences, both, differences } from "./switch/both.js";

export type { Mode, InForce } from "./switch/mode.js";

export { modeOf, formatShown, inForce } from "./switch/mode.js";

export { translated, walksOf, checksOf } from "./switch/rust.js";

export { sameProblem, hashObject, fsckObject, specialFiles, specialFileProblem, isDotGit } from "./switch/objects.js";

export type { Sink } from "./switch/ingest.js";

export { coreLimits, rustIngestPack, unmatched, bothIngestPack, ingestPack } from "./switch/ingest.js";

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

/** What a meter has left of each counter. */
const leftOf = (meter: Meter): Allowance => ({ bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") });

/** What `reached` came to, as `both` compares it: the targets reached, sorted, and what the meter had left after. */
interface Walked {
  found: string[];
  left: Allowance;
}

const walkedShown = (w: Walked) => `${w.found.join(" ") || "nothing"} reached, ${w.left.bytes} bytes, ${w.left.items} items and ${w.left.reach} of reach left`;

/**
 * Whether a statement reads objects' bodies. Those it reads by id, which cannot change while a
 * request holds its share of the repository's lock: an object's bytes are its id's, and gc, the
 * one that deletes, waits for the lock alone. So `both`'s second walk reads them again, rather than
 * hold what the first read (up to the meter's `reach` of commits) until it is over.
 */
const readsBodies = (query: string) => query.includes("hex(z)");

/**
 * The most `both` keeps of the rows the Rust's walk got, to answer the TypeScript's walk with
 * (`Answered`), counted as `answerBytes` counts them. A walk that gets more (a want on a deleted
 * branch of a large history: about a million rows) is not compared, so that a mode for testing,
 * which end-to-end runs use on the server, does not hold several hundred MiB outside every limit.
 */
export const REPLAY_BYTES = 32 << 20;

/** The answers a walk got from the database, by statement and parameters, in the order it got them, and their bytes as `answerBytes` counts them; null once those passed the bound, when none is kept. */
interface Answered {
  rows: Map<string, Row[][]> | null;
  bytes: number;
}

const statementKey = (query: string, params: SqlValue[]) => JSON.stringify([query, ...params.map(String)]);

// What V8 holds for a kept answer beside its text, measured on the heap after a collection while
// the rows of a whole walk were kept: 53.2 MiB for a line of 51,000 commits (one row a statement)
// and 13.1 MiB for 20,000 commits read 400 a statement. A count of the rows' text alone (64 bytes
// a row, 8 a value) came to a sixth of the first, and left the statements' keys out.
const STATEMENT_BYTES = 320;
const ROW_BYTES = 352;
const VALUE_BYTES = 32;

/**
 * What keeping one answer is counted as holding: for the statement its key and
 * `STATEMENT_BYTES`, for each row `ROW_BYTES`, and for each value `VALUE_BYTES` and the length
 * of its text. The rows kept are ids, types and sizes (bodies are never kept). Within a tenth of
 * what V8 held in both measurements above, which a test holds to within twice.
 */
export function answerBytes(query: string, params: SqlValue[], rows: Row[]): number {
  let n = STATEMENT_BYTES + statementKey(query, params).length;

  for (const row of rows) {
    n += ROW_BYTES;

    for (const v of Object.values(row)) n += VALUE_BYTES + String(v).length;
  }

  return n;
}

/** `sql`, keeping in `answered` every answer but those that read bodies, until they pass `bound`; then none. */
const recording =
  (answered: Answered, bound: number) =>
  (sql: Sql): Sql => ({
    async execute<R extends Row = Row>(query: string, ...params: SqlValue[]): Promise<R[]> {
      const rows = await sql.execute<R>(query, ...params);
      const kept = answered.rows;

      if (kept && !readsBodies(query)) {
        const key = statementKey(query, params);

        answered.bytes += answerBytes(query, params, rows);

        if (answered.bytes > bound) answered.rows = null;
        else kept.set(key, [...(kept.get(key) ?? []), rows]);
      }

      return rows;
    },
    transaction: (fn) => sql.transaction(fn),
  });

/**
 * `sql`, answering a statement the first walk made as the database answered it then, each answer
 * once and in order: the refs and which commits and tags there were, as they were when the first
 * walk read them, though a write landed since. A statement the first walk did not make, or one that
 * reads bodies, goes to the database.
 */
const replaying =
  (answered: Answered) =>
  (sql: Sql): Sql => ({
    execute<R extends Row = Row>(query: string, ...params: SqlValue[]): Promise<R[]> {
      const rows = answered.rows?.get(statementKey(query, params))?.shift();

      // SAFETY: these rows are the database's answer to this very statement, which `recording`
      // kept as the rows it returned to a caller who named the same columns.
      return rows === undefined ? sql.execute<R>(query, ...params) : Promise.resolve(rows as R[]);
    },
    transaction: (fn) => sql.transaction(fn),
  });

/**
 * `reached` under `both`: the Rust walks on the request's meter, and its answer is used; then the
 * TypeScript walks the same database, charged to a meter of its own with what the request's had
 * left before the Rust's walk, so that the request is charged once, and answered what the Rust's
 * walk was answered (`replaying`), so that a write that lands between the two walks is no
 * difference. The two must reach the same targets and leave the same on each counter, or both
 * refuse, for a limit or not alike. Where the Rust's walk got more rows than `replayBytes`, they
 * are dropped as it goes, the TypeScript does not walk, and one warning says so, with a code of its
 * own (`GROVE_FORMAT_UNCOMPARED`): it is no difference.
 */
export function bothReached(ts: Reached, rust: Reached, differences: Differences, replayBytes = REPLAY_BYTES): Reached {
  return async (d, targets) => {
    const own = new Meter(leftOf(d.meter));
    const answered: Answered = { rows: new Map(), bytes: 0 };

    const outcomeOf = async (walk: Reached, on: Db): Promise<Outcome<Walked>> => {
      const o = await settled(() => walk(on, targets));

      return o.threw ? o : { threw: false, value: { found: [...o.value].toSorted(), left: leftOf(on.meter) } };
    };

    const r = await outcomeOf(rust, d.through(recording(answered, replayBytes), d.meter));

    if (!answered.rows) {
      process.emitWarning(`reached(ids, ${targets.length * 40} bytes): not compared, the Rust's walk got over ${replayBytes} bytes of rows to answer the TypeScript's with`, { code: "GROVE_FORMAT_UNCOMPARED" });

      if (r.threw) throw r.error;

      return new Set(r.value.found);
    }

    const t = await outcomeOf(ts, d.through(replaying(answered), own));
    const limit = (o: Outcome<Walked>) => o.threw && o.error instanceof LimitError;
    const differ = t.threw !== r.threw || limit(t) !== limit(r) || (!t.threw && !r.threw && walkedShown(t.value) !== walkedShown(r.value));

    if (differ) differences.add({ call: "reached", kind: "ids", size: targets.length * 40, ts: shown(t, walkedShown), rust: shown(r, walkedShown) });

    if (r.threw) throw r.error;

    // The Rust's answer, which it reached on the request's meter.
    return new Set(r.value.found);
  };
}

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

/** The work of every Rust walk of `reached` this process has finished: a test's count of what the Rust did, which V8 cannot see. */
let walked = 0;

/** What the Rust's walks of `reached` have done so far in this process (`walk::Reach::work`); 0 under `ts`. */
export const walkWork = () => walked;

/** Which of `targets` the refs reach (reached.ts), from the implementation GROVE_FORMAT chose. */
export const reached: Reached =
  addon === undefined
    ? tsReached
    : mode === "both"
      ? bothReached(
          tsReached,
          rustReached(walksOf(addon), (work) => {
            walked += work;
          }),
          differences,
        )
      : rustReached(walksOf(addon), (work) => {
          walked += work;
        });

/** The work of every Rust walk of gc's marking this process has finished, which V8 cannot see. */
let marked = 0;

/** What the Rust's walks of gc's marking have done so far in this process (`walk::Reach::work`); 0 under `ts`. */
export const markWork = () => marked;

const countMark = (work: number) => {
  marked += work;
};

/** gc's marking (marked.ts), from the implementation GROVE_FORMAT chose; under `both`, the stricter of the two. */
export const mark: Mark = addon === undefined ? tsMark : mode === "both" ? bothMark(tsMark, rustMark(walksOf(addon), countMark), differences) : rustMark(walksOf(addon), countMark);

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

// What a client asks, and the lines the server writes.

/** Two byte strings alike, byte for byte. */
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.compare(a, b) === 0;

/** What a difference shows of a request: its first 300 characters, since a request may hold 8 MiB. */
const clipped = <T>(show: (value: T) => string) => (value: T) => {
  const shownValue = show(value);

  return shownValue.length > 300 ? `${shownValue.slice(0, 300)}…` : shownValue;
};

/** Bytes as a difference shows them: their length and their hash. */
const bytesShown = (b: Uint8Array) => `${b.length} bytes, ${sha1(b)}`;

/**
 * What the core may read of a request: the lines the request's meter has left, and its bytes, or
 * `max` if that is fewer (a push's ref updates). The meter's Infinity, or a fraction, is made what
 * the core takes, as `coreLimits` makes them.
 */
const boundOf = (meter: Meter, max = Infinity) => ({ lines: bytesLimit(meter.left("items")), bytes: bytesLimit(Math.min(max, meter.left("bytes"))) });

/**
 * The Rust's refusal of a request's bound, in the store's words, as the TypeScript's reading
 * words it: past its bytes, the push's ref updates past `max` ("ref updates over 1024 KiB"),
 * or the meter's bytes; past its lines, the meter's items ("over 1048576 pkt-lines, ..."). The
 * code stays, the stable name of which bound it was. Any other error is the store's as
 * `translated` makes it.
 */
function requestError(thrown: Error, meter: Meter, max: number): Error {
  const error = translated(thrown);
  const code = "code" in error ? error.code : undefined;

  if (!(error instanceof LimitError)) return error;

  if (code === "pktline.too_many_lines") return Object.assign(meter.exhausted("items", error), { code });

  if (code === "pktline.too_much" && max <= meter.left("bytes")) return Object.assign(new LimitError(`ref updates over ${max / 1024} KiB`, { cause: error }), { code });

  if (code === "pktline.too_much") return Object.assign(meter.exhausted("bytes", error), { code });

  return error;
}

/** What a reading of a request counted, or charged: the core's `{ lines, bytes }`, items and bytes on the meter. */
type Spent = { lines: number; bytes: number };

/**
 * What the core counted of a request, which the addon writes into `counted` (`[lines, bytes]`) as
 * soon as the core returns, before it makes any JavaScript value; undefined if it did not (the
 * core was never called: an argument the addon refused, a panic before it).
 */
function countedOf(counted: Float64Array): Spent | undefined {
  const [lines = Number.NaN, bytes = Number.NaN] = counted;

  return Number.isSafeInteger(lines) && Number.isSafeInteger(bytes) ? { lines, bytes } : undefined;
}

/** Charges `meter` what a reading counted, a line an item, as the TypeScript charges it line by line. */
function charge(meter: Meter, spent: Spent) {
  meter.charge("items", spent.lines);
  meter.charge("bytes", spent.bytes);
}

/**
 * Runs a reading of a request in the addon within `meter` (and `max` bytes), then charges the
 * meter what the core counted, whether the reading returned or threw, whatever threw: a refused
 * reading did the work it counted before it refused, as the TypeScript's charges each line as it
 * reads it, and so did one whose result JavaScript made fail to be made (a setter on
 * `Object.prototype` that throws). The count is the one the addon wrote into `counted` before it
 * made anything JavaScript can see. What was charged is told to `charged` too. The refusal's
 * words are chosen before the charge, from what the meter had left when the reading began.
 */
function rustRead<T>(meter: Meter, max: number, call: (bound: Spent, counted: Float64Array) => T, charged: (spent: Spent) => void): T {
  const counted = new Float64Array([Number.NaN, Number.NaN]);

  const told = () => {
    const spent = countedOf(counted);

    if (spent !== undefined) {
      charge(meter, spent);
      charged(spent);
    }
  };

  let read: T;

  try {
    read = call(boundOf(meter, max), counted);
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const refusal = requestError(error, meter, max);

    told();

    throw refusal;
  }

  told();

  return read;
}

/**
 * A copy of what `meter` has left, for the TypeScript's reading under `both` (the request's meter
 * is the Rust's to charge), which counts what is taken from it, an Infinity too.
 */
class Tally extends Meter {
  readonly spent: Spent = { lines: 0, bytes: 0 };

  constructor(meter: Meter) {
    super({ bytes: meter.left("bytes"), items: meter.left("items"), reach: meter.left("reach") });
  }

  override take(c: Counter, n: number): boolean {
    const taken = super.take(c, n);

    if (taken && c === "items") this.spent.lines += n;

    if (taken && c === "bytes") this.spent.bytes += n;

    return taken;
  }
}

const spentShown = (s: Spent) => `charged ${s.lines} items and ${s.bytes} bytes`;

/**
 * Runs `ts` and `rust` on a request, answers with `rust`'s, and records a difference: one throws
 * and the other does not, they throw for a limit and not, the answers disagree, or they charged
 * the meter differently. A refusal's wording is not compared. The TypeScript charges a Tally of
 * what `meter` has left; the Rust charges `meter`, and says what it charged.
 */
function comparedRequest<T>(c: Comparison<T>, meter: Meter, ts: (meter: Meter) => T, rust: (charged: (spent: Spent) => void) => T, differences: Differences): T {
  const own = new Tally(meter);
  const rustSpent: Spent = { lines: 0, bytes: 0 };
  const t = outcome(() => ts(own));
  const r = outcome(() => rust((spent) => Object.assign(rustSpent, spent)));
  const limit = (o: Outcome<T>) => o.threw && o.error instanceof LimitError;
  const sameSpent = own.spent.lines === rustSpent.lines && own.spent.bytes === rustSpent.bytes;
  const differ = t.threw !== r.threw || limit(t) !== limit(r) || !sameSpent || (!t.threw && !r.threw && !c.agree(t.value, r.value));

  if (differ) differences.add({ call: c.call, kind: c.kind, size: c.size, ts: `${shown(t, c.show)}, ${spentShown(own.spent)}`, rust: `${shown(r, c.show)}, ${spentShown(rustSpent)}` });

  if (r.threw) throw r.error;

  return r.value;
}

const commandShown = (c: PushCommand) => `${c.old ?? "none"} ${c.new ?? "none"} ${Buffer.from(c.name).toString("latin1")} as ${c.text === null ? "no text" : JSON.stringify(c.text)}`;

const pushShown = (p: Push) => `${p.commands.map(commandShown).join("; ") || "no command"}, the pack at ${p.end}`;

/** Two readings of a push agree on every command (its ids, its name's bytes and its text) and on where the pack begins. What follows the NUL is acted on by neither. */
const samePush = (a: Push, b: Push) =>
  a.end === b.end && a.commands.length === b.commands.length && a.commands.every((c, i) => {
    const d = b.commands[i];

    return d !== undefined && c.old === d.old && c.new === d.new && c.text === d.text && sameBytes(c.name, d.name);
  });

/** What is told what a Rust reading charged, when nothing is to be told. */
const untold = () => {};

function rustReadPush(addon: Addon, body: Buffer, meter: Meter, maxRefBytes: number, charged: (spent: Spent) => void = untold): Push {
  const read = rustRead(meter, maxRefBytes, (bound, counted) => addon.readPush(bound, body, counted), charged);

  return { commands: read.commands, capabilities: read.capabilities, end: read.end };
}

/** The ref names to match, each followed by a NUL, in one buffer: one argument for the addon however many. */
const namesBuffer = (names: string[]) => Buffer.from(names.map((n) => `${n}\0`).join(""));

function rustReadFetchV2(addon: Addon, body: Buffer, meter: Meter, charged: (spent: Spent) => void = untold): FetchV2 {
  const read = rustRead(meter, Infinity, (bound, counted) => ({ ...addon.readFetchV2(bound, body, counted), bound }), charged);

  if (read.command === "end") return { command: "end" };

  if (read.command === "fetch") {
    const { wants, haves, done, ofsDelta, thinPack, includeTag } = read;

    return { command: "fetch", wants, haves, done, ofsDelta, thinPack, includeTag };
  }

  // The core reads the request again for its prefixes, charging nothing (the reading was charged
  // once), within the bound the first reading was given: `read.bound`, from before that reading
  // was charged, on purpose, so that the second reading reads what the first read.
  const prefixes: RefPrefixes = {
    wanted: (names) => Array.from(rustCall(() => addon.refsWanted(read.bound, body, namesBuffer(names))), (flag) => flag === 1),
  };

  return { command: "ls-refs", peel: read.peel, symrefs: read.symrefs, unborn: read.unborn, prefixes };
}

const fetchV2Shown = (f: FetchV2) => {
  if (f.command === "end") return "end";

  if (f.command === "ls-refs") return `ls-refs${f.peel ? " peel" : ""}${f.symrefs ? " symrefs" : ""}${f.unborn ? " unborn" : ""}`;

  const flags = [f.done && "done", f.ofsDelta && "ofs-delta", f.thinPack && "thin-pack", f.includeTag && "include-tag"].filter(Boolean).join(" ");

  return `fetch of ${f.wants.join(" ") || "no want"}, having ${f.haves.join(" ") || "none"}${flags ? `, ${flags}` : ""}`;
};

/** Two readings of a v2 request agree on its command and all it asks; an ls-refs' prefixes are compared when they are asked which refs they want. */
const sameFetchV2 = (a: FetchV2, b: FetchV2) => fetchV2Shown(a) === fetchV2Shown(b);

/** An ls-refs' prefixes under `both`: each asking runs both, compares their answers, and gives the Rust's. Neither charges the meter. */
function bothPrefixes(ts: RefPrefixes, rust: RefPrefixes, differences: Differences): RefPrefixes {
  return {
    wanted: (names) => {
      const shownFlags = (flags: boolean[]) => names.filter((_, i) => flags[i]).join(" ") || "none";
      const agree = (a: boolean[], b: boolean[]) => a.length === b.length && a.every((x, i) => x === b[i]);

      return compared({ call: "refsWanted", kind: "names", size: names.length, agree, show: clipped(shownFlags) }, () => ts.wanted(names), () => rust.wanted(names), differences);
    },
  };
}

function rustReadFetchV1(addon: Addon, body: Buffer, meter: Meter, charged: (spent: Spent) => void = untold): FetchV1 {
  const { wants, negotiation, ofsDelta, framing } = rustRead(meter, Infinity, (bound, counted) => addon.readFetchV1(bound, body, counted), charged);

  return { wants, negotiation, ofsDelta, framing };
}

const framingShown = (f: FetchV1["framing"]) => (f === "raw" ? "raw" : `side-band of ${f.packet}`);

const fetchV1Shown = (f: FetchV1) => `${f.wants.join(" ") || "no want"}, ${f.negotiation}${f.ofsDelta ? ", ofs-delta" : ""}, ${framingShown(f.framing)}`;

/** What a client asks, read by one implementation or by both. */
export interface Requests {
  readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push;
  readFetchV2(body: Buffer, meter: Meter): FetchV2;
  readFetchV1(body: Buffer, meter: Meter): FetchV1;
}

/** What a client asks, read by the Rust (exported for a test that reads requests as `rust` does, beside the TypeScript's). */
export const rustRequests = (addon: Addon): Requests => ({
  readPush: (body, meter, maxRefBytes) => rustReadPush(addon, body, meter, maxRefBytes),
  readFetchV2: (body, meter) => rustReadFetchV2(addon, body, meter),
  readFetchV1: (body, meter) => rustReadFetchV1(addon, body, meter),
});

/**
 * What a client asks, read as `both` reads it: by the TypeScript and the Rust, answering with the
 * Rust's reading and charging the request's meter what the Rust counted, and adding to
 * `differences` every request on which the two differ, in what they read or in what they charged.
 * The switch's readings under `both` are these, with its own `differences`; a test may make its
 * own, to read requests as `both` does without counting them there.
 */
export function bothRequests(addon: Addon, differences: Differences): Requests {
  return {
    readPush: (body, meter, maxRefBytes) =>
      comparedRequest(
        { call: "readPush", kind: "push", size: body.length, agree: samePush, show: clipped(pushShown) },
        meter,
        (own) => tsReadPush(body, own, maxRefBytes),
        (charged) => rustReadPush(addon, body, meter, maxRefBytes, charged),
        differences,
      ),
    readFetchV2: (body, meter) => {
      let tsPrefixes: RefPrefixes | undefined;

      const ts = (own: Meter) => {
        const read = tsReadFetchV2(body, own);

        if (read.command === "ls-refs") tsPrefixes = read.prefixes;

        return read;
      };

      const read = comparedRequest({ call: "readFetchV2", kind: "fetch", size: body.length, agree: sameFetchV2, show: clipped(fetchV2Shown) }, meter, ts, (charged) => rustReadFetchV2(addon, body, meter, charged), differences);

      if (read.command !== "ls-refs") return read;

      // The TypeScript read no ls-refs: the difference is counted already, and the Rust's answers alone.
      return tsPrefixes === undefined ? read : { ...read, prefixes: bothPrefixes(tsPrefixes, read.prefixes, differences) };
    },
    readFetchV1: (body, meter) => {
      const agree = (a: FetchV1, b: FetchV1) => fetchV1Shown(a) === fetchV1Shown(b);

      return comparedRequest({ call: "readFetchV1", kind: "fetch", size: body.length, agree, show: clipped(fetchV1Shown) }, meter, (own) => tsReadFetchV1(body, own), (charged) => rustReadFetchV1(addon, body, meter, charged), differences);
    },
  };
}

/** The readings of requests GROVE_FORMAT chose: none under `ts`, whose are request.ts's. */
const requests = addon === undefined ? undefined : mode === "both" ? bothRequests(addon, differences) : rustRequests(addon);

/** A push's commands, as `readPush` in format/request.ts reads them, from the implementation GROVE_FORMAT chose, within the request's meter and `maxRefBytes` of ref updates. */
export function readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push {
  return requests === undefined ? tsReadPush(body, meter, maxRefBytes) : requests.readPush(body, meter, maxRefBytes);
}

/** A protocol v2 request, from the implementation GROVE_FORMAT chose, within the request's meter. */
export function readFetchV2(body: Buffer, meter: Meter): FetchV2 {
  return requests === undefined ? tsReadFetchV2(body, meter) : requests.readFetchV2(body, meter);
}

/** A protocol v0/v1 fetch, from the implementation GROVE_FORMAT chose, within the request's meter. */
export function readFetchV1(body: Buffer, meter: Meter): FetchV1 {
  return requests === undefined ? tsReadFetchV1(body, meter) : requests.readFetchV1(body, meter);
}

/**
 * Whether a ref may be named `name`, in a move that deletes it (`deleting`) or any other: git's
 * check-ref-format, from the implementation GROVE_FORMAT chose. The TypeScript's takes a ref of
 * one part under refs/ (refs/x) in any move; the Rust's, as git's receive-pack, only to delete it.
 *
 * A string that is not well-formed (a lone surrogate) is no name in every mode, before either
 * looks at it: it has no UTF-8, and SQLite, like Buffer.from, would store it with U+FFFD in the
 * surrogate's place, another name than the one asked for.
 */
export function validRefName(name: string, deleting = false): boolean {
  if (!name.isWellFormed()) return false;

  if (addon === undefined) return tsValidRefName(name);

  const rust = () => rustCall(() => addon.validRefName(Buffer.from(name), deleting));

  if (mode !== "both") return rust();

  return compared({ call: "validRefName", kind: deleting ? "deleted" : "moved", size: Buffer.byteLength(name), agree: (a, b) => a === b, show: String }, () => tsValidRefName(name), rust, differences);
}

/** HEAD and the refs as the addon takes them, packed as its loader (crates/format-napi/index.js) says above its `advertisement`. */
function packedRefs(refs: AdvertisedRef[], head: Head) {
  return {
    head: Buffer.from(`${head.id ?? ZERO}${head.target}`),
    refs: Buffer.from(refs.map((r) => `${r.id}${r.peeled ?? ZERO}${r.name}\0`).join("")),
  };
}

/** What the server answers `GET info/refs?service=…`, from the implementation GROVE_FORMAT chose. */
export function advertisement(service: Service, refs: AdvertisedRef[], head: Head, v2: boolean): Buffer {
  if (addon === undefined) return tsAdvertisement(service, refs, head, v2);

  const rust = () => {
    const packed = packedRefs(refs, head);

    return asBuffer(rustCall(() => addon.advertisement(service, v2, packed.head, packed.refs)));
  };

  if (mode !== "both") return rust();

  return compared({ call: "advertisement", kind: service, size: refs.length, agree: sameBytes, show: bytesShown }, () => tsAdvertisement(service, refs, head, v2), rust, differences);
}

/** `data` as one pkt-line, from the implementation GROVE_FORMAT chose. */
export function pkt(data: string | Uint8Array): Buffer {
  if (addon === undefined) return tsPkt(data);

  const bytes = data instanceof Uint8Array ? data : Buffer.from(data);
  const rust = () => asBuffer(rustCall(() => addon.pkt(bytes)));

  if (mode !== "both") return rust();

  return compared({ call: "pkt", kind: "line", size: bytes.length, agree: sameBytes, show: bytesShown }, () => tsPkt(data), rust, differences);
}

/**
 * `data` in side-band packets of at most `packet` bytes on `band`, from the implementation
 * GROVE_FORMAT chose: the TypeScript's one packet at a time, the Rust's all of them in one buffer,
 * one call into the addon.
 */
export function sideband(band: number, data: Buffer, packet: number): Iterable<Buffer> {
  if (addon === undefined) return tsSideband(band, data, packet);

  const rust = () => asBuffer(rustCall(() => addon.sideband(band, data, packet)));

  if (mode !== "both") return [rust()];

  return [compared({ call: "sideband", kind: `band ${band}`, size: data.length, agree: sameBytes, show: bytesShown }, () => Buffer.concat([...tsSideband(band, data, packet)]), rust, differences)];
}

/** A constant packet, the Rust's under `rust` and `both` (compared with the TypeScript's once, as the switch loads). */
function constant(call: "FLUSH" | "DELIM", ts: Buffer, rust: () => Uint8Array): Buffer {
  if (mode === "ts") return ts;

  const r = asBuffer(rustCall(rust));

  if (mode !== "both") return r;

  return compared({ call, kind: "packet", size: ts.length, agree: sameBytes, show: bytesShown }, () => ts, () => r, differences);
}

/** The flush-pkt, which ends a section. */
export const FLUSH: Buffer = constant("FLUSH", TS_FLUSH, () => (addon === undefined ? TS_FLUSH : addon.FLUSH));

/** The delim-pkt, which separates the parts of a protocol v2 section. */
export const DELIM: Buffer = constant("DELIM", TS_DELIM, () => (addon === undefined ? TS_DELIM : addon.DELIM));
