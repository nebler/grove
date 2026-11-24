import { FIXED_READ_ROWS } from "./limits.js";
import type { Counter, Meter } from "./meter.js";
import { type Declared, STATEMENTS, type Values } from "./statements.js";

export type SqlValue = string | number | bigint | Uint8Array | null;

export type Row = Record<string, SqlValue>;

export interface Sql {
  execute<R extends Row = Row>(sql: string, ...params: SqlValue[]): Promise<R[]>;
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

type Catalogue = typeof STATEMENTS;

type Name = keyof Catalogue;

type Of<K extends Declared["kind"]> = { [N in Name]: Catalogue[N]["kind"] extends K ? N : never }[Name];

type ArgsOf<N extends Name> = Parameters<Catalogue[N]["params"]>;

export type RowOf<N extends Name> = Catalogue[N] extends { readonly row?: infer R } ? R : never;

const width = (v: SqlValue) => (typeof v === "string" || v instanceof Uint8Array ? v.length : 0);

interface Compiled {
  declared: Declared;
  names: string[];
  widths: number[];
  sized: string[];
  per: number[];
}

const COMPILED = new Map<string, Compiled>(Object.entries(STATEMENTS).map(([name, declared]: [string, Declared]) => {
  const columns = "columns" in declared ? Object.entries(declared.columns) : [];
  const sized = declared.kind === "charged" ? Object.entries(declared.sized) : [];

  return [name, { declared, names: columns.map(([c]) => c), widths: columns.map(([, w]) => w ?? 0), sized: sized.map(([c]) => c), per: sized.map(([, p]) => p ?? 1) }];
}));

function declarationOf(name: string): Compiled {
  const compiled = COMPILED.get(name);

  if (!compiled) throw new Error(`no statement is declared as ${name}`);

  return compiled;
}

function checked(name: string, statement: Compiled, rows: Row[]): number {
  const [first] = rows;

  if (first && Object.keys(first).length !== statement.names.length + statement.sized.length) throw new Error(`${name} returned ${Object.keys(first).length} columns, not the ${statement.names.length + statement.sized.length} it declares`);

  let sized = 0;

  for (const row of rows) {
    for (let i = 0; i < statement.names.length; i++) {
      if (width(row[statement.names[i] ?? ""] ?? null) > (statement.widths[i] ?? 0)) throw new Error(`${name} returned a ${statement.names[i]} wider than the ${statement.widths[i]} it declares`);
    }

    for (let i = 0; i < statement.sized.length; i++) sized += width(row[statement.sized[i] ?? ""] ?? null) / (statement.per[i] ?? 1);
  }

  return sized;
}

function bounded(name: string, declared: Declared, most: number, probe: number): number {
  if (!(Number.isSafeInteger(most) && most >= 0 && most + probe <= ("limit" in declared && declared.limit !== "?" ? declared.limit : Number.MAX_SAFE_INTEGER))) {
    throw new RangeError(`${name} is bounded by its LIMIT, which ${most} rows pass`);
  }

  return most + probe;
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

function refusedFixed(rows: number, query: string): Promise<never> | undefined {
  if (!(Number.isSafeInteger(rows) && rows >= 0 && rows <= FIXED_READ_ROWS)) return Promise.reject(new RangeError(`a fixed read is of 0 to ${FIXED_READ_ROWS} rows, not ${rows}`));

  if (selectsStoredBytes(query)) return Promise.reject(new RangeError(`a fixed read selects stored bytes, which only a charged read may: ${query.slice(0, 120)}`));

  return undefined;
}

const VALUES = "{values}";

function tuples(name: string, values: Values<unknown[]>, args: unknown[]): string {
  const n = values.count(...args);

  if (!(Number.isSafeInteger(n) && n >= 1 && n <= values.most)) throw new RangeError(`${name} writes 1 to ${values.most} rows, not ${n}`);

  return Array.from({ length: n }, () => values.tuple).join(", ");
}

export const gateOf = (sql: Sql) => new Gate(sql);

export class Gate {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async fixed<N extends Of<"fixed">>(name: N, ...args: ArgsOf<N>): Promise<RowOf<N>[]> {
    const rows = await this.#read(name, args, 1);

    if (rows.length > this.#most(name, args)) throw new Error(`${name} returned more than the ${this.#most(name, args)} rows it is bounded by`);

    return rows;
  }

  page<N extends Of<"page">>(name: N, ...args: ArgsOf<N>): Promise<RowOf<N>[]> {
    return this.#read(name, args, 0);
  }

  async charged<N extends Of<"charged">>(meter: Meter, name: N, ...args: ArgsOf<N>): Promise<RowOf<N>[]> {
    const { declared } = declarationOf(name);

    if (declared.kind !== "charged") throw new Error(`${name} is not a charged read`);

    const charge = declared.charge(...args);
    const counter: Counter = "bytes" in charge ? "bytes" : "items";
    const most = "bytes" in charge ? charge.bytes : charge.items;

    if (!meter.take(counter, most)) throw meter.refusal(counter);

    let rows: Row[];
    let sized: number;

    try {
      rows = await this.#rows(name, args, 1);
      sized = checked(name, declarationOf(name), rows);
    } catch (e) {
      meter.giveBack(counter, most);
      throw e;
    }

    if (rows.length > this.#most(name, args)) {
      meter.giveBack(counter, most);
      meter.refuse(counter);
    }

    const used = declared.used ? declared.used(rows, ...args) : most;

    if (!(sized <= most && used >= 0 && used <= most)) throw new RangeError(`${name} charged ${most} ${counter}, returned ${sized} and kept ${used}`);

    meter.giveBack(counter, most - used);

    // SAFETY: checked() compared the rows with the columns the statement declares.
    return rows as RowOf<N>[];
  }

  async write<N extends Of<"write">>(name: N, ...args: ArgsOf<N>): Promise<void> {
    const { declared } = declarationOf(name);

    if (declared.kind !== "write") throw new Error(`${name} is not a write`);

    const text = declared.values ? declared.text.replace(VALUES, tuples(name, declared.values, args)) : declared.text;

    if ((await this.#sql.execute(text, ...declared.params(...args))).length) throw new Error(`the write ${name} returned rows`);
  }

  fixedText<R extends Row>(rows: number, query: string, ...params: SqlValue[]): Promise<R[]> {
    return refusedFixed(rows, query) ?? this.#limited<R>(rows + 1, query, params).then((out) => {
      if (out.length > rows) throw new Error(`a statement bounded by ${rows} rows returned more: ${query.slice(0, 120)}`);

      return out;
    });
  }

  pageText<R extends Row>(rows: number, query: string, ...params: SqlValue[]): Promise<R[]> {
    return refusedFixed(rows, query) ?? this.#limited<R>(rows, query, params);
  }

  chargedText<R extends Row>(meter: Meter, bound: Bound<R>, query: string, ...params: SqlValue[]): Promise<R[]> {
    if (!(Number.isSafeInteger(bound.rows) && bound.rows >= 0)) return Promise.reject(new RangeError(`a charged read is of a whole number of rows, not ${bound.rows}`));

    const counter = "bytes" in bound ? "bytes" : "items";
    const most = "bytes" in bound ? bound.bytes : bound.items;

    if (!meter.take(counter, most)) return Promise.reject(meter.refusal(counter));

    return this.#limited<R>(bound.rows + 1, query, params).then((out) => {
      if (out.length > bound.rows) {
        meter.giveBack(counter, most);
        throw meter.refusal(counter);
      }

      const used = bound.used ? bound.used(out) : most;

      if (!(used >= 0 && used <= most)) throw new RangeError(`a read charged ${most} ${counter} used ${used}: ${query.slice(0, 120)}`);

      meter.giveBack(counter, most - used);

      return out;
    }, (e: Error) => {
      meter.giveBack(counter, most);
      throw e;
    });
  }

  async writeText(query: string, ...params: SqlValue[]): Promise<void> {
    if (READS.test(query)) throw new RangeError(`a write returns no rows: ${query.slice(0, 120)}`);

    await this.#sql.execute(query, ...params);
  }

  transaction<T>(fn: (gate: Gate) => Promise<T>): Promise<T> {
    return this.#sql.transaction((tx) => fn(new Gate(tx)));
  }

  #limited<R extends Row>(rows: number, query: string, params: SqlValue[]): Promise<R[]> {
    return query.startsWith("INSERT") ? this.#sql.execute<R>(query, ...params) : this.#sql.execute<R>(`${query} LIMIT ${rows}`, ...params);
  }

  #most(name: string, args: unknown[]): number {
    const { declared } = declarationOf(name);

    return declared.kind === "write" ? 0 : declared.most(...args);
  }

  async #read<N extends Of<"fixed" | "page">>(name: N, args: unknown[], probe: number): Promise<RowOf<N>[]> {
    const rows = await this.#rows(name, args, probe);

    checked(name, declarationOf(name), rows);

    // SAFETY: checked() compared the rows with the columns the statement declares.
    return rows as RowOf<N>[];
  }

  #rows(name: string, args: unknown[], probe: number): Promise<Row[]> {
    const { declared } = declarationOf(name);

    if (declared.kind === "write") throw new Error(`${name} is a write`);

    const limit = bounded(name, declared, declared.most(...args), probe);
    const params = declared.params(...args);

    return this.#sql.execute(declared.text, ...(declared.limit === "?" ? [...params, limit] : params));
  }
}

export const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");

export function chunks<T>(items: T[], n: number): T[][] {
  const out: T[][] = [];

  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));

  return out;
}
