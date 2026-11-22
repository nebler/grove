import { DatabaseSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../../packages/store/src/index.js";

export function sqliteFile(path: string): Sql {
  const db = new DatabaseSync(path);
  let queue: Promise<void> = Promise.resolve();

  // SAFETY: the store names the columns it selects, and node:sqlite returns values a Row holds.
  const run = <R extends Row>(query: string, params: SqlValue[]) => db.prepare(query).all(...params) as R[];

  const inTransaction: Sql = {
    execute: async (query, ...params) => run(query, params),
    transaction: (fn) => fn(inTransaction),
  };

  const oneAtATime = <T>(step: () => Promise<T>): Promise<T> => {
    const done = queue.then(step);

    queue = done.then(() => undefined, () => undefined);

    return done;
  };

  return {
    execute: (query, ...params) => oneAtATime(async () => run(query, params)),
    transaction: (fn) => oneAtATime(async () => {
      db.exec("BEGIN");

      try {
        const result = await fn(inTransaction);

        db.exec("COMMIT");

        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }),
  };
}
