// The SQL a repository lives in. RivetKit's `c.db` fits as it is; OpenOrange wraps `ctx.storage.sql`.

export type SqlValue = string | number | bigint | Uint8Array | null;

/** A result row. Callers name its columns; the tables are ours, so the names and types are known. */
export type Row = Record<string, SqlValue>;

/**
 * What the store relies on:
 * - `transaction(fn)` applies fn's statements all or none, and transactions run one at a time.
 * - A transaction is isolated: a statement run outside it (`execute`) never runs inside it, but
 *   waits until the transaction ends (RivetKit's db.transaction does; OpenOrange's adapter queues
 *   statements behind an open storage.transaction, which would otherwise refuse them).
 * - `execute` alone is one atomic statement.
 * gc's safety rests on the first two (see gc.ts); nothing relies on statements outside a
 * transaction seeing each other in any order but the one they were awaited in.
 */
export interface Sql {
  execute<R extends Row = Row>(sql: string, ...params: SqlValue[]): Promise<R[]>;
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/** `?, ?, ?` for an IN list of `n` values. */
export const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");

/** How many oids one IN list names: well under SQLite's limit of bound parameters. */
export const READ_BATCH = 400;

/** Runs `fn` on `items` READ_BATCH (or `n`) at a time. */
export async function inBatches<T>(items: T[], fn: (part: T[]) => Promise<void>, n = READ_BATCH): Promise<void> {
  for (let i = 0; i < items.length; i += n) await fn(items.slice(i, i + n));
}

/** `items` in lists of at most `n`. */
export function chunks<T>(items: T[], n: number): T[][] {
  const out: T[][] = [];

  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));

  return out;
}
