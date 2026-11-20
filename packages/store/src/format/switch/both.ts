// What `both` compares with: the differences it counts, what a call answered, and how one
// synchronous call is run twice and compared (switch/mode.ts's head says when).
import { createHash } from "node:crypto";
import type { ObjectType } from "../objects.js";

export type HashObject = (kind: ObjectType, data: Uint8Array) => string;

/** The calls that go through this switch. */
export type Call =
  | "hashObject"
  | "ingestPack"
  | "reached"
  | "mark"
  | "check"
  | "select"
  | "fsckObject"
  | "specialFiles"
  | "specialFileProblem"
  | "isDotGit"
  | "readPush"
  | "readFetchV2"
  | "refsWanted"
  | "readFetchV1"
  | "validRefName"
  | "advertisement"
  | "pkt"
  | "sideband"
  | "FLUSH"
  | "DELIM";

/** The most differences kept; the count goes on past it. */
const KEPT = 100;

/** One call whose two answers differ: what it was asked (a type or kind, and a size), and what each answered. */
export interface Difference {
  call: Call;
  kind: string;
  size: number;
  ts: string;
  rust: string;
}

/** The differences `both` found: how many in all, and the last 100. */
export class Differences {
  count = 0;
  readonly last: Difference[] = [];
  readonly #log: (d: Difference) => void;

  constructor(log: (d: Difference) => void) {
    this.#log = log;
  }

  add(d: Difference) {
    this.count += 1;
    this.last.push(d);

    if (this.last.length > KEPT) this.last.shift();

    this.#log(d);
  }
}

/** What a call answered: a value, or what it threw. */
export type Outcome<T> = { threw: false; value: T } | { threw: true; error: Error };

export function outcome<T>(call: () => T): Outcome<T> {
  try {
    return { threw: false, value: call() };
  } catch (error) {
    return { threw: true, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

export async function settled<T>(call: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { threw: false, value: await call() };
  } catch (error) {
    return { threw: true, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** What was thrown, as a difference shows it: its code or class, and its message. */
function shownError(error: Error): string {
  if ("code" in error) return `throws ${String(error.code)}: ${error.message}`;

  return `throws ${error.name}: ${error.message}`;
}

/** An outcome as a difference shows it: the value, or what was thrown. */
export function shown<T>(o: Outcome<T>, show: (value: T) => string): string {
  return o.threw ? shownError(o.error) : show(o.value);
}

/** `hashObject` that runs both and answers with `rust`'s, recording where the two differ. */
export function both(ts: HashObject, rust: HashObject, differences: Differences): HashObject {
  return (kind, data) => {
    const t = outcome(() => ts(kind, data));
    const r = outcome(() => rust(kind, data));
    const differ = t.threw !== r.threw || (!t.threw && !r.threw && t.value !== r.value);

    if (differ) differences.add({ call: "hashObject", kind, size: data.length, ts: shown(t, String), rust: shown(r, String) });

    if (r.threw) throw r.error;

    return r.value;
  };
}

/** How one synchronous call is compared under `both`: what it was asked, when two answers agree, and how one is shown. */
export interface Comparison<T> {
  call: Call;
  kind: string;
  size: number;
  agree: (ts: T, rust: T) => boolean;
  show: (value: T) => string;
}

/** Runs `ts` and `rust`, answers with `rust`'s, and records a difference: one throws and the other does not, or the answers disagree. */
export function compared<T>(c: Comparison<T>, ts: () => T, rust: () => T, differences: Differences): T {
  const t = outcome(ts);
  const r = outcome(rust);
  const differ = t.threw !== r.threw || (!t.threw && !r.threw && !c.agree(t.value, r.value));

  if (differ) differences.add({ call: c.call, kind: c.kind, size: c.size, ts: shown(t, c.show), rust: shown(r, c.show) });

  if (r.threw) throw r.error;

  return r.value;
}

export const sha1 = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("hex");

/** The differences found in this process under `both`; none under the other modes. */
export const differences = new Differences((d) =>
  process.emitWarning(`${d.call}(${d.kind}, ${d.size} bytes): the TypeScript gives ${d.ts}, the Rust ${d.rust}`, { code: "GROVE_FORMAT_DIFFERENCE" }),
);
