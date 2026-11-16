// The SQL a repository lives in. RivetKit's `c.db` fits as it is; OpenOrange wraps `ctx.storage.sql`.

export type SqlValue = string | number | bigint | Uint8Array | null;

/** A result row. Callers name its columns; the tables are ours, so the names and types are known. */
export type Row = Record<string, SqlValue>;

export interface Sql {
  execute<R extends Row = Row>(sql: string, ...params: SqlValue[]): Promise<R[]>;
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/** `?, ?, ?` for an IN list of `n` values. */
export const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");
