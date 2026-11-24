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

interface Held<V> {
  value: V;
  cost: number;
}

export class KeptMap<K, V> {
  readonly #budget: Budget;
  readonly #items = new Map<K, Held<V>>();

  constructor(budget: Budget) {
    this.#budget = budget;
  }

  get size(): number {
    return this.#items.size;
  }

  has(k: K): boolean {
    return this.#items.has(k);
  }

  get(k: K): V | undefined {
    return this.#items.get(k)?.value;
  }

  tryAdd(k: K, value: V, cost: number): boolean {
    const held = this.#items.get(k);

    if (held) {
      held.value = value;

      return true;
    }

    if (!this.#budget.take(cost)) return false;

    this.#items.set(k, { value, cost });

    return true;
  }

  add(k: K, value: V, cost: number): void {
    if (!this.tryAdd(k, value, cost)) throw this.#budget.refusal();
  }

  touch(k: K): void {
    const held = this.#items.get(k);

    if (!held) return;

    this.#items.delete(k);
    this.#items.set(k, held);
  }

  oldest(): K | undefined {
    for (const k of this.#items.keys()) return k;

    return undefined;
  }

  evict(k: K): void {
    const held = this.#items.get(k);

    if (!held) return;

    this.#items.delete(k);
    this.#budget.giveBack(held.cost);
  }

  drop(k: K): void {
    this.#items.delete(k);
  }

  *keys(): Generator<K> {
    yield* this.#items.keys();
  }

  *values(): Generator<V> {
    for (const held of this.#items.values()) yield held.value;
  }

  *entries(): Generator<[K, V]> {
    for (const [k, held] of this.#items) yield [k, held.value];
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
    if (!this.#budget.take(cost)) throw this.#budget.refusal();

    this.#items.push(item);
  }

  all(): readonly T[] {
    return this.#items;
  }

  [Symbol.iterator](): IterableIterator<T> {
    return this.#items.values();
  }
}
