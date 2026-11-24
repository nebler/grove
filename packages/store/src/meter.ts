import { EDIT_BYTES, FETCH_BYTES, FETCH_ITEMS, DEFAULT_METER_ITEMS, PUSH_BYTES, REACH_BYTES, READ_BYTES } from "./limits.js";
import { LimitError } from "./errors.js";

export type Counter = "bytes" | "items" | "reach";

export type Allowance = Record<Counter, number>;

const mib = (n: number) => `${n / 2 ** 20} MiB`;

const SAY: Record<Counter, (limit: number) => string> = {
  bytes: (l) => `the request inflates to over ${mib(l)}`,
  items: (l) => `over ${l} pkt-lines, refs, tree entries or commits`,
  reach: (l) => `over ${mib(l)} of commits and tags to look through`,
};

export class Meter {
  readonly #limit: Allowance;
  readonly #left: Allowance;
  readonly #say: Record<Counter, (limit: number) => string>;

  constructor(allowance: Allowance, say: Partial<Record<Counter, (limit: number) => string>> = {}) {
    this.#limit = { ...allowance };
    this.#left = { ...allowance };
    this.#say = { ...SAY, ...say };
  }

  charge(c: Counter, n: number): void {
    if (!this.take(c, n)) throw new LimitError(this.#say[c](this.#limit[c]));
  }

  take(c: Counter, n: number): boolean {
    if (!(n >= 0 && n <= this.#left[c])) return false;

    this.#left[c] -= n;

    return true;
  }

  giveBack(c: Counter, n: number): void {
    if (!(n >= 0 && this.#left[c] + n <= this.#limit[c])) throw new RangeError(`${n} ${c} given back, more than was taken`);

    this.#left[c] += n;
  }

  left(c: Counter): number {
    return this.#left[c];
  }

  exhausted(c: Counter, cause: Error): LimitError {
    return new LimitError(this.#say[c](this.#limit[c]), { cause });
  }
}

export const pushMeter = (bytes = PUSH_BYTES) => new Meter({ bytes, items: DEFAULT_METER_ITEMS, reach: 0 });

export const fetchMeter = () => new Meter({ bytes: FETCH_BYTES, items: FETCH_ITEMS, reach: REACH_BYTES });

export const callMeter = () => new Meter({ bytes: PUSH_BYTES, items: DEFAULT_METER_ITEMS, reach: 0 });

export const editMeter = () => new Meter({ bytes: EDIT_BYTES, items: DEFAULT_METER_ITEMS, reach: 0 }, { bytes: (l) => `the commit's edited trees come to over ${mib(l)}: change fewer paths at once` });

export const readMeter = () => new Meter({ bytes: READ_BYTES, items: DEFAULT_METER_ITEMS, reach: 0 });

export const unmetered = () => new Meter({ bytes: Infinity, items: Infinity, reach: Infinity });
