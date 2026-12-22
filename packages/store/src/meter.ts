import { FETCH_BYTES, FETCH_ITEMS, DEFAULT_METER_ITEMS, PUSH_BYTES, REACH_BYTES, READ_BYTES, READ_REBUILD_HELD_BYTES, REBUILD_BYTES } from "./limits.js";
import { LimitError } from "./errors.js";

type Granted = "bytes" | "items" | "reach";

type Rebuilding = "rebuilt" | "held";

export type Counter = Granted | Rebuilding;

export type Allowance = Record<Granted, number> & Partial<Record<Rebuilding, number>>;

type Counts = Record<Counter, number>;

const countsOf = (a: Allowance): Counts => ({ ...a, rebuilt: a.rebuilt ?? Math.max(a.bytes, REBUILD_BYTES), held: a.held ?? 0 });

const mib = (n: number) => `${n / 2 ** 20} MiB`;

const SAY: Record<Counter, (limit: number) => string> = {
  bytes: (l) => `the request inflates to over ${mib(l)}`,
  items: (l) => `over ${l} pkt-lines, refs, tree entries or commits`,
  reach: (l) => `over ${mib(l)} of commits and tags to look through`,
  rebuilt: (l) => `the stored versions it is rebuilt from come to over ${mib(l)}`,
  held: (l) => `the request holds over ${mib(l)} of stored versions at once`,
};

export interface Reservation {
  settle(used: number): void;
}

export class Meter {
  readonly #limit: Counts;
  readonly #left: Counts;
  #heldOfBytes = 0;
  readonly #say: Record<Counter, (limit: number) => string>;

  readonly #refusal: new (message: string) => LimitError;

  constructor(allowance: Allowance, say: Partial<Record<Counter, (limit: number) => string>> = {}, refusal: new (message: string) => LimitError = LimitError) {
    this.#limit = countsOf(allowance);
    this.#left = countsOf(allowance);
    this.#say = { ...SAY, ...say };
    this.#refusal = refusal;
  }

  charge(c: Counter, n: number): void {
    if (!this.take(c, n)) this.refuse(c);
  }

  refuse(c: Counter): never {
    throw this.refusal(c);
  }

  refusal(c: Counter): LimitError {
    const Refused = c === "bytes" ? this.#refusal : LimitError;

    return new Refused(this.#say[c](this.#limit[c]));
  }

  take(c: Counter, n: number): boolean {
    if (!(n >= 0 && n <= this.#left[c])) return false;

    this.#left[c] -= n;

    return true;
  }

  reserve(c: Counter, n: number): Reservation {
    this.charge(c, n);

    let open = true;

    return {
      settle: (used) => {
        if (!open) throw new Error(`a reservation of ${n} ${c} settled twice`);

        if (!(used >= 0 && used <= n)) throw new RangeError(`${used} ${c} used of a reservation of ${n}`);

        open = false;
        this.#left[c] += n - used;
      },
    };
  }

  giveBack(c: Counter, n: number): void {
    if (!(n >= 0 && this.#left[c] + n <= this.#limit[c])) throw new RangeError(`${n} ${c} given back, more than was charged`);

    this.#left[c] += n;
  }

  hold(n: number): void {
    const apart = Math.min(n, this.#left.held);

    this.charge("bytes", n - apart);
    this.#left.held -= apart;
    this.#heldOfBytes += n - apart;
  }

  letGo(n: number): void {
    const ofBytes = Math.min(n, this.#heldOfBytes);

    this.giveBack("held", n - ofBytes);
    this.giveBack("bytes", ofBytes);
    this.#heldOfBytes -= ofBytes;
  }

  left(c: Counter): number {
    return this.#left[c];
  }

  scratch(): Meter {
    const copy = new Meter({ ...this.#left, reach: 0 }, this.#say, this.#refusal);

    Object.assign(copy.#limit, this.#limit);

    return copy;
  }

  exhausted(c: Counter, cause: Error): LimitError {
    return new LimitError(this.#say[c](this.#limit[c]), { cause });
  }
}

export const pushMeter = (bytes = PUSH_BYTES) => new Meter({ bytes, items: DEFAULT_METER_ITEMS, reach: 0 });

export const fetchMeter = () => new Meter({ bytes: FETCH_BYTES, items: FETCH_ITEMS, reach: REACH_BYTES });

export const callMeter = () => new Meter({ bytes: PUSH_BYTES, items: DEFAULT_METER_ITEMS, reach: 0 });

type Refusal = new (message: string) => LimitError;

export const editMeter = (bytes: number, refusal: Refusal) => new Meter({ bytes, items: DEFAULT_METER_ITEMS, reach: 0 }, { bytes: (l) => `the commit's edited trees come to over ${mib(l)}: change fewer paths at once` }, refusal);

export const tipReadMeter = (bytes: number, refusal: Refusal) => new Meter({ bytes, items: DEFAULT_METER_ITEMS, reach: 0 }, { bytes: (l) => `the branch's tip is a commit over ${mib(l)} whose tree's line is not where it is read first: it can't be committed on` }, refusal);

export const treeReadMeter = (bytes: number, refusal: Refusal) => new Meter({ bytes, items: DEFAULT_METER_ITEMS, reach: 0 }, { bytes: (l) => `the trees on the commit's paths come to over ${mib(l)}` }, refusal);

export const readMeter = () => new Meter({ bytes: READ_BYTES, items: DEFAULT_METER_ITEMS, reach: 0, held: READ_REBUILD_HELD_BYTES });

export const unmetered = () => new Meter({ bytes: Infinity, items: Infinity, reach: Infinity });
