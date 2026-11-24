import { LimitError } from "./errors.js";
import type { Counter, Meter } from "./meter.js";

export interface Budget {
  take(n: number): boolean;
  giveBack(n: number): void;
  refusal(): LimitError;
}

export const meterBudget = (meter: Meter, c: Counter): Budget => ({
  take: (n) => meter.take(c, n),
  giveBack: (n) => meter.giveBack(c, n),
  refusal: () => meter.refusal(c),
});

export class Allowance implements Budget {
  readonly #most: number;
  readonly #say: string;
  #left: number;

  constructor(most: number, say: string) {
    this.#most = most;
    this.#left = most;
    this.#say = say;
  }

  take(n: number): boolean {
    if (!(n >= 0 && n <= this.#left)) return false;

    this.#left -= n;

    return true;
  }

  giveBack(n: number): void {
    if (!(n >= 0 && this.#left + n <= this.#most)) throw new RangeError(`${n} given back to an allowance of ${this.#most}, more than was taken`);

    this.#left += n;
  }

  refusal(): LimitError {
    return new LimitError(this.#say);
  }

  left(): number {
    return this.#left;
  }
}

function refused(what: string): never {
  throw new TypeError(`${what} can change after it is kept: a kept value is a string, a number, a boolean, null, bytes, a KeptMap or a KeptList, or a plain record of those`);
}

function settled<T>(value: T): T {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;

  if (typeof value === "function") refused("a function");

  if (ArrayBuffer.isView(value) || value instanceof KeptMap || value instanceof KeptList) return value;

  const prototype: unknown = Object.getPrototypeOf(value);

  if (prototype !== Object.prototype && prototype !== null) refused(Array.isArray(value) ? "an array" : "an object that is not a plain record");

  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);

    if (typeof key === "symbol" || !field?.enumerable || field.get !== undefined || field.set !== undefined) refused(`a record's ${String(key)}, which is a symbol, hidden or an accessor,`);
  }

  const fields: unknown[] = Object.values(value);

  for (const field of fields) settled(field);

  return Object.freeze(value);
}

export class KeptMap<K extends string | number | bigint, V> {
  readonly #budget: Budget;
  readonly #cost: (k: K, v: V) => number;
  readonly #items = new Map<K, V>();

  constructor(budget: Budget, cost: (k: K, v: V) => number) {
    this.#budget = budget;
    this.#cost = cost;
  }

  get size(): number {
    return this.#items.size;
  }

  has(k: K): boolean {
    return this.#items.has(k);
  }

  get(k: K): V | undefined {
    return this.#items.get(k);
  }

  tryAdd(k: K, value: V): boolean {
    settled(value);

    const held = this.#items.get(k);
    const more = this.#cost(k, value) - (held === undefined ? 0 : this.#cost(k, held));

    if (more > 0 && !this.#budget.take(more)) return false;

    if (more < 0) this.#budget.giveBack(-more);

    this.#items.set(k, value);

    return true;
  }

  add(k: K, value: V): void {
    if (!this.tryAdd(k, value)) throw this.#budget.refusal();
  }

  touch(k: K): void {
    const held = this.#items.get(k);

    if (held === undefined) return;

    this.#items.delete(k);
    this.#items.set(k, held);
  }

  oldest(): K | undefined {
    for (const k of this.#items.keys()) return k;

    return undefined;
  }

  evict(k: K): void {
    const held = this.#items.get(k);

    if (held === undefined) return;

    this.#items.delete(k);
    this.#budget.giveBack(this.#cost(k, held));
  }

  drop(k: K): void {
    this.#items.delete(k);
  }

  keys(): IterableIterator<K> {
    return this.#items.keys();
  }

  values(): IterableIterator<V> {
    return this.#items.values();
  }

  entries(): IterableIterator<[K, V]> {
    return this.#items.entries();
  }
}

export class KeptList<T> {
  readonly #budget: Budget;
  readonly #items: T[] = [];

  constructor(budget: Budget) {
    this.#budget = budget;
  }

  get length(): number {
    return this.#items.length;
  }

  at(i: number): T | undefined {
    return this.#items[i];
  }

  push(item: T, cost: number): void {
    settled(item);

    if (!this.#budget.take(cost)) throw this.#budget.refusal();

    this.#items.push(item);
  }

  make(cost: number, build: () => T): void {
    if (!this.#budget.take(cost)) throw this.#budget.refusal();

    let item: T;

    try {
      item = settled(build());
    } catch (e) {
      this.#budget.giveBack(cost);
      throw e;
    }

    this.#items.push(item);
  }

  all(): readonly T[] {
    return this.#items;
  }

  [Symbol.iterator](): IterableIterator<T> {
    return this.#items.values();
  }
}
