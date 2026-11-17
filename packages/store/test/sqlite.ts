// An in-memory SQLite `Sql` for tests, on node:sqlite (built into Node 22.5 and later). It keeps
// sql.ts's contract as RivetKit does: transactions run one at a time, and a statement outside a
// transaction waits for the open one to end rather than run inside it.
import { DatabaseSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../src/sql.js";

export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  let queue: Promise<void> = Promise.resolve();

  const run = <R extends Row>(query: string, params: SqlValue[]) => {
    const stmt = db.prepare(query);

    // SAFETY: the caller names the columns of its own query; node:sqlite returns them as
    // strings, numbers, bigints, Uint8Arrays or nulls, which is what a Row holds.
    return stmt.all(...params) as R[];
  };

  // Inside a transaction: its statements run at once.
  const tx: Sql = {
    execute: async <R extends Row = Row>(query: string, ...params: SqlValue[]) => run<R>(query, params),
    transaction: (fn) => fn(tx),
  };

  /** Runs `step` after everything queued so far, and holds the queue until it ends. */
  const queued = <T>(step: () => Promise<T>): Promise<T> => {
    const done = queue.then(step);

    queue = done.then(() => undefined, () => undefined);

    return done;
  };

  return {
    execute: <R extends Row = Row>(query: string, ...params: SqlValue[]) => queued(async () => run<R>(query, params)),
    transaction: (fn) => queued(async () => {
      db.exec("BEGIN");

      try {
        const result = await fn(tx);

        db.exec("COMMIT");

        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }),
  };
}
