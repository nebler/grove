import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../../packages/store/src/index.js";

export interface SqliteFile {
  sql: Sql;
  close(): void;
}

const STATEMENTS_KEPT = 128;

export function sqliteFile(path: string): SqliteFile {
  const db = new DatabaseSync(path);
  const kept = new Map<string, StatementSync>();
  let queue: Promise<void> = Promise.resolve();

  const prepared = (query: string) => {
    const statement = kept.get(query) ?? db.prepare(query);

    kept.delete(query);
    kept.set(query, statement);

    const [oldest] = kept.keys();

    if (kept.size > STATEMENTS_KEPT && oldest !== undefined) kept.delete(oldest);

    return statement;
  };

  // SAFETY: the store names the columns it selects, and node:sqlite returns values a Row holds.
  const run = <R extends Row>(query: string, params: SqlValue[]) => prepared(query).all(...params) as R[];

  const inTransaction: Sql = {
    execute: async (query, ...params) => run(query, params),
    transaction: (fn) => fn(inTransaction),
  };

  const rollBack = () => {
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
