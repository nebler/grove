// An in-memory SQLite `Sql` for tests, on node:sqlite (built into Node 22.5 and later).
import { DatabaseSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../src/sql.js";

export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");

  const sql: Sql = {
    execute: async <R extends Row = Row>(query: string, ...params: SqlValue[]) => {
      const stmt = db.prepare(query);

      // SAFETY: the caller names the columns of its own query; node:sqlite returns them as
      // strings, numbers, bigints, Uint8Arrays or nulls, which is what a Row holds.
      return stmt.all(...params) as R[];
    },
    transaction: async (fn) => {
      db.exec("BEGIN");

      try {
        const result = await fn(sql);

        db.exec("COMMIT");

        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };

  return sql;
}
