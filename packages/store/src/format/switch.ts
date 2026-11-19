// Which implementation of the format layer runs: the TypeScript beside this file, or the Rust
// crate (crates/format) through its Node addon (crates/format-napi). GROVE_FORMAT chooses, read
// once when this module loads:
//
// - `ts`, or unset: the TypeScript. The addon is never loaded, so a clone without Rust runs.
// - `rust`: the addon. If it cannot be loaded, loading this module fails at once.
// - `both`: both run and the Rust's answer is used. Where the two differ (another value, or one
//   throws and the other does not), the difference is counted, the last 100 are kept in
//   `differences`, and each is logged once as a Node warning with the code
//   GROVE_FORMAT_DIFFERENCE (the store's log seam is per repository and does not reach here; on
//   the server the warning is in the container's log). A difference is never thrown.
//
// This is the only file that imports the addon. Only `hashObject` goes through it so far.
import { type ObjectType, hashObject as tsHashObject } from "./objects.js";

export type Mode = "ts" | "rust" | "both";

type HashObject = (kind: ObjectType, data: Uint8Array) => string;

/** The most differences kept; the count goes on past it. */
const KEPT = 100;

/** One call whose two answers differ: what it was asked, by size, and what each answered. */
export interface Difference {
  call: "hashObject";
  kind: ObjectType;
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

/** The mode GROVE_FORMAT's value names; any other value is an error naming the three. */
export function modeOf(value: string | undefined): Mode {
  if (value === undefined || value === "ts") return "ts";

  if (value === "rust" || value === "both") return value;

  throw new Error(`GROVE_FORMAT is "${value}": it must be ts (the default), rust or both`);
}

/** What a call answered: a value, or what it threw. */
type Outcome = { threw: false; value: string } | { threw: true; error: unknown };

function outcome(call: () => string): Outcome {
  try {
    return { threw: false, value: call() };
  } catch (error) {
    return { threw: true, error };
  }
}

/** An outcome as a difference shows it: the value, or the code and message of what was thrown. */
function shown(o: Outcome): string {
  if (!o.threw) return o.value;

  if (!(o.error instanceof Error)) return `throws ${String(o.error)}`;

  return "code" in o.error ? `throws ${String(o.error.code)}: ${o.error.message}` : `throws ${o.error.message}`;
}

/** `hashObject` that runs both and answers with `rust`'s, recording where the two differ. */
export function both(ts: HashObject, rust: HashObject, differences: Differences): HashObject {
  return (kind, data) => {
    const t = outcome(() => ts(kind, data));
    const r = outcome(() => rust(kind, data));
    const differ = t.threw !== r.threw || (!t.threw && !r.threw && t.value !== r.value);

    if (differ) differences.add({ call: "hashObject", kind, size: data.length, ts: shown(t), rust: shown(r) });

    if (r.threw) throw r.error;

    return r.value;
  };
}

async function loadAddon(mode: Mode) {
  try {
    return await import("grove-format-napi");
  } catch (e) {
    throw new Error(`GROVE_FORMAT=${mode} needs the Node addon, which did not load: build it with scripts/build-addon.sh`, { cause: e });
  }
}

const mode = modeOf(process.env.GROVE_FORMAT);
const addon = mode === "ts" ? undefined : await loadAddon(mode);

/** The differences found in this process under `both`; none under the other modes. */
export const differences = new Differences((d) =>
  process.emitWarning(`hashObject(${d.kind}, ${d.size} bytes): the TypeScript gives ${d.ts}, the Rust ${d.rust}`, { code: "GROVE_FORMAT_DIFFERENCE" }),
);

/** The id of an object of type `kind` with content `data`, from the implementation GROVE_FORMAT chose. */
export const hashObject: HashObject = addon === undefined ? tsHashObject : mode === "both" ? both(tsHashObject, addon.hashObject, differences) : addon.hashObject;
