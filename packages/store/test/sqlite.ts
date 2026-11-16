// An in-memory SQLite `Sql` for tests, on node:sqlite (built into Node 22.5 and later).
import { DatabaseSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../src/sql.js";

export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  // Transactions run one at a time, as RivetKit's db.transaction and a Durable Object's do.
  let queue: Promise<void> = Promise.resolve();

  const sql: Sql = {
    execute: async <R extends Row = Row>(query: string, ...params: SqlValue[]) => {
      const stmt = db.prepare(query);

      // SAFETY: the caller names the columns of its own query; node:sqlite returns them as
      // strings, numbers, bigints, Uint8Arrays or nulls, which is what a Row holds.
      return stmt.all(...params) as R[];
    },
    transaction: (fn) => {
      const run = queue.then(async () => {
        db.exec("BEGIN");

        try {
          const result = await fn(sql);

          db.exec("COMMIT");

          return result;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      });

      queue = run.then(() => undefined, () => undefined);

      return run;
    },
  };

  return sql;
}
