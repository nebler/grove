// A fetch's walk through the switch (driven in reached.ts): `both`'s comparison of the two walks,
// which replays to the TypeScript's what the Rust's was answered.
import { LimitError } from "../../errors.js";
import { type Allowance, Meter } from "../../meter.js";
import type { Db } from "../../db.js";
import type { Row, Sql, SqlValue } from "../../sql.js";
import { type Reached, rustReached, tsReached } from "../reached.js";
import { type Differences, type Outcome, settled, shown, differences } from "./both.js";
import { started, inForce } from "./mode.js";
import { walksOf } from "./rust.js";

const mode = inForce.mode;
const addon = started.addon;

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
