import { setImmediate, setTimeout } from "node:timers/promises";
import type { Counter, Meter } from "./meter.js";
import { type Declared, STATEMENTS, type Values, fits, width } from "./statements.js";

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

export type LentSql = Pick<Sql, "execute">;

export type Lent<A extends unknown[]> = (sql: LentSql, ...args: A) => Promise<void>;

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

  if (first && !(Object.keys(first).length === statement.names.length + statement.sized.length && statement.names.every((c) => c in first) && statement.sized.every((c) => c in first))) {
    throw new Error(`${name} returned the columns ${Object.keys(first).join(", ")}, not the ones it declares`);
  }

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

const VALUES = "{values}";

function tuples(name: string, values: Values<unknown[]>, args: unknown[]): string {
  const n = values.count(...args);

  if (!(Number.isSafeInteger(n) && n >= 1 && n <= values.most)) throw new RangeError(`${name} writes 1 to ${values.most} rows, not ${n}`);

  return Array.from({ length: n }, () => values.tuple).join(", ");
}

async function lentFor(sql: Sql, part: (lent: LentSql) => Promise<void>): Promise<void> {
  const started: Promise<unknown>[] = [];
  let open = true;

  const lent: LentSql = {
    execute: <R extends Row = Row>(text: string, ...params: SqlValue[]): Promise<R[]> => {
      if (!open) return Promise.reject(new Error("the handle a commit lent its alongside is closed: the host's part has settled"));

      const running = sql.execute<R>(text, ...params);

      started.push(running);

      return running;
    },
  };

  const settled = () => {
    open = false;

    return Promise.allSettled(started);
  };

  try {
    await part(lent);
  } catch (e) {
    await settled();
    throw e;
  }

  const failed = (await settled()).find((s) => s.status === "rejected");

  if (failed) throw failed.reason;
}

export function yielding(sql: Sql, everyMs: number, asideMs: number, busy: () => boolean): Sql {
  let since = performance.now();

  const turn = async () => {
    if (performance.now() - since < everyMs) return;

    await setImmediate();

    for (const end = performance.now() + asideMs; busy() && performance.now() < end;) await setTimeout(1);

    since = performance.now();
  };

  return {
    execute: async (text, ...params) => {
      await turn();

      return sql.execute(text, ...params);
    },
    transaction: async (fn) => {
      await turn();

      return sql.transaction(fn);
    },
  };
}

export const gateOf = (sql: Sql) => new Gate(sql);

export class Gate {
  readonly #sql: Sql;
  readonly #inTransaction: boolean;

  constructor(sql: Sql, inTransaction = false) {
    this.#sql = sql;
    this.#inTransaction = inTransaction;
  }

  fixed<N extends Of<"fixed">>(name: N, ...args: ArgsOf<N>): Promise<RowOf<N>[]> {
    return this.#read(name, args, 1);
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

    if (!(sized <= most && used >= 0 && used <= most)) {
      meter.giveBack(counter, most);

      throw new RangeError(`${name} charged ${most} ${counter}, returned ${sized} and kept ${used}`);
    }

    meter.giveBack(counter, most - used);

    // SAFETY: checked() compared the rows with the columns the statement declares.
    return rows as RowOf<N>[];
  }

  async write<N extends Of<"write">>(name: N, ...args: ArgsOf<N>): Promise<void> {
    const { declared } = declarationOf(name);

    if (declared.kind !== "write") throw new Error(`${name} is not a write`);

    const text = declared.values ? declared.text.replace(VALUES, tuples(name, declared.values, args)) : declared.text;
    const params = declared.params(...args);
    const widths = declared.values?.widths ?? declared.widths;

    if (widths) fits(params, widths);

    if ((await this.#sql.execute(text, ...params)).length) throw new Error(`the write ${name} returned rows`);
  }

  transaction<T>(fn: (gate: Gate) => Promise<T>): Promise<T> {
    return this.#sql.transaction((tx) => fn(new Gate(tx, true)));
  }

  lend<A extends unknown[]>(part: Lent<A>, ...args: A): Promise<void> {
    if (!this.#inTransaction) throw new Error("only a transaction's gate lends the host its own handle");

    return lentFor(this.#sql, (sql) => part(sql, ...args));
  }

  #most(name: string, args: unknown[]): number {
    const { declared } = declarationOf(name);

    return declared.kind === "write" ? 0 : declared.most(...args);
  }

  async #read<N extends Of<"fixed" | "page">>(name: N, args: unknown[], probe: number): Promise<RowOf<N>[]> {
    const rows = await this.#rows(name, args, probe);

    if (rows.length > this.#most(name, args)) throw new Error(`${name} returned more than the ${this.#most(name, args)} rows it is bounded by`);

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

export function chunks<T>(items: T[], n: number): T[][] {
  const out: T[][] = [];

  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));

  return out;
}
