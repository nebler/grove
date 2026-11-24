import { FIXED_READ_ROWS } from "./limits.js";
import type { Meter } from "./meter.js";

export type SqlValue = string | number | bigint | Uint8Array | null;

export type Row = Record<string, SqlValue>;

export interface Sql {
  execute<R extends Row = Row>(sql: string, ...params: SqlValue[]): Promise<R[]>;
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

export type Bound<R> = { rows: number; used?: (rows: R[]) => number } & ({ bytes: number } | { items: number });

const WORD = /\w/;
const STORED_LENGTH = /length\((\w+\.)?$/;

function selectsStoredBytes(query: string): boolean {
  for (let at = query.indexOf("z"); at !== -1; at = query.indexOf("z", at + 1)) {
    if (WORD.test(query[at - 1] ?? "") || WORD.test(query[at + 1] ?? "")) continue;

    if (!STORED_LENGTH.test(query.slice(Math.max(0, at - 40), at))) return true;
  }

  return false;
}
const READS = /^\s*(SELECT|WITH)\b|\bRETURNING\b/i;

function checkFixed(rows: number, query: string): void {
  if (!(Number.isSafeInteger(rows) && rows >= 0 && rows <= FIXED_READ_ROWS)) throw new RangeError(`a fixed read is of 0 to ${FIXED_READ_ROWS} rows, not ${rows}`);

  if (selectsStoredBytes(query)) throw new RangeError(`a fixed read selects stored bytes, which only a charged read may: ${query.slice(0, 120)}`);
}

export class Gate {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async fixed<R extends Row>(rows: number, query: string, ...params: SqlValue[]): Promise<R[]> {
    checkFixed(rows, query);

    const out = await this.#limited<R>(rows + 1, query, params);

    if (out.length > rows) throw new Error(`a statement bounded by ${rows} rows returned more: ${query.slice(0, 120)}`);

    return out;
  }

  async page<R extends Row>(rows: number, query: string, ...params: SqlValue[]): Promise<R[]> {
    checkFixed(rows, query);

    return this.#limited<R>(rows, query, params);
  }

  async charged<R extends Row>(meter: Meter, bound: Bound<R>, query: string, ...params: SqlValue[]): Promise<R[]> {
    if (!(Number.isSafeInteger(bound.rows) && bound.rows >= 0)) throw new RangeError(`a charged read is of a whole number of rows, not ${bound.rows}`);

    const counter = "bytes" in bound ? "bytes" : "items";
    const most = "bytes" in bound ? bound.bytes : bound.items;
    const reserved = meter.reserve(counter, most);
    let out: R[];

    try {
      out = await this.#limited<R>(bound.rows + 1, query, params);
    } catch (e) {
      reserved.settle(0);
      throw e;
    }

    if (out.length > bound.rows) {
      reserved.settle(0);
      meter.refuse(counter);
    }

    reserved.settle(bound.used ? bound.used(out) : most);

    return out;
  }

  async write(query: string, ...params: SqlValue[]): Promise<void> {
    if (READS.test(query)) throw new RangeError(`a write returns no rows: ${query.slice(0, 120)}`);

    await this.#sql.execute(query, ...params);
  }

  transaction<T>(fn: (gate: Gate) => Promise<T>): Promise<T> {
    return this.#sql.transaction((tx) => fn(new Gate(tx)));
  }

  #limited<R extends Row>(rows: number, query: string, params: SqlValue[]): Promise<R[]> {
    return query.startsWith("INSERT") ? this.#sql.execute<R>(query, ...params) : this.#sql.execute<R>(`${query} LIMIT ${rows}`, ...params);
  }
}

export const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");

export function chunks<T>(items: T[], n: number): T[][] {
  const out: T[][] = [];

  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));

  return out;
}
