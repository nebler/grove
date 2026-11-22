import { DatabaseSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../../packages/store/src/index.js";

export interface SqliteFile {
  sql: Sql;
  close(): void;
}

export function sqliteFile(path: string): SqliteFile {
  const db = new DatabaseSync(path);
  let queue: Promise<void> = Promise.resolve();

  // SAFETY: the store names the columns it selects, and node:sqlite returns values a Row holds.
  const run = <R extends Row>(query: string, params: SqlValue[]) => db.prepare(query).all(...params) as R[];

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
