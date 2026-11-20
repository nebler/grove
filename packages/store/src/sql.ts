// The SQL a repository lives in. RivetKit's `c.db` fits as it is; OpenOrange wraps `ctx.storage.sql`.

export type SqlValue = string | number | bigint | Uint8Array | null;

/** A result row. Callers name its columns; the tables are ours, so the names and types are known. */
export type Row = Record<string, SqlValue>;

/**
 * What the store relies on:
 * - `transaction(fn)` applies fn's statements all or none, and transactions run one at a time.
 * - A statement run outside a transaction (`execute`) never runs inside an open one: it waits
 *   until that ends. RivetKit's db.transaction does this; OpenOrange's adapter queues statements
 *   behind an open storage.transaction, which would otherwise refuse them.
 * - `execute` alone is one atomic statement.
 * Statements outside a transaction are seen in the order they were awaited, and no other order.
 */
export interface Sql {
  execute<R extends Row = Row>(sql: string, ...params: SqlValue[]): Promise<R[]>;
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/** `?, ?, ?` for an IN list of `n` values. */
export const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");

/** How many oids one IN list names: well under SQLite's limit of bound parameters. */
export const READ_BATCH = 400;

/**
 * What one query returns of objects' stored bytes: a run, or one object larger than this. Here
 * beside READ_BATCH, not in db.ts, which re-exports it, so that format/reached.ts can take it
 * without loading db.ts, which loads the switch, which loads reached.ts.
 */
export const RUN_BYTES = 8 << 20;

/** `items` in lists of at most `n`. */
export function chunks<T>(items: T[], n: number): T[][] {
  const out: T[][] = [];

  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));

  return out;
}
