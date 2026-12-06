import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../../packages/store/src/index.js";

export interface SqliteFile {
  sql: Sql;
  close(): void;
}

const STATEMENTS_KEPT = 128;
const KEPT_BOUND_BYTES = 16 << 10;

const changesSchema = (query: string) => /^\s*(CREATE|ALTER|DROP)\b/i.test(query);

const boundBytes = (params: SqlValue[]) => params.reduce((n: number, v) => n + (v instanceof Uint8Array ? v.length : String(v).length), 0);

export function sqliteFile(path: string): SqliteFile {
  const db = new DatabaseSync(path);
  const kept = new Map<string, StatementSync>();
  let queue: Promise<void> = Promise.resolve();

  const prepared = (query: string, params: SqlValue[]) => {
    if (boundBytes(params) > KEPT_BOUND_BYTES) return db.prepare(query);

    const statement = kept.get(query) ?? db.prepare(query);

    kept.delete(query);
    kept.set(query, statement);

    const [oldest] = kept.keys();

    if (kept.size > STATEMENTS_KEPT && oldest !== undefined) kept.delete(oldest);

    return statement;
  };

  const run = <R extends Row>(query: string, params: SqlValue[]) => {
    // SAFETY: the store names the columns it selects, and node:sqlite returns values a Row holds.
    const rows = prepared(query, params).all(...params) as R[];

    if (changesSchema(query)) kept.clear();

    return rows;
  };

  const inTransaction: Sql = {
    execute: async (query, ...params) => run(query, params),
    transaction: (fn) => fn(inTransaction),
  };

  const rollBack = () => {
    kept.clear();

    try {
      db.exec("ROLLBACK");
    } catch (e) {
      if (!(e instanceof Error && e.message.includes("no transaction is active"))) throw e;
    }
  };

  const oneAtATime = <T>(step: () => Promise<T>): Promise<T> => {
    const done = queue.then(step);

    queue = done.then(() => undefined, () => undefined);

    return done;
  };

  const sql: Sql = {
    execute: (query, ...params) => oneAtATime(async () => run(query, params)),
    transaction: (fn) => oneAtATime(async () => {
      db.exec("BEGIN");

      try {
        const result = await fn(inTransaction);

        db.exec("COMMIT");

        return result;
      } catch (e) {
        rollBack();

        throw e;
      }
    }),
  };

  return { sql, close: () => db.close() };
}
