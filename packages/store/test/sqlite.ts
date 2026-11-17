// An in-memory SQLite `Sql` for tests, on node:sqlite (built into Node 22.5 and later). It keeps
// sql.ts's contract as RivetKit does: transactions run one at a time, and a statement outside a
// transaction waits for the open one to end rather than run inside it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../src/sql.js";

export interface MemoryOptions {
  /** A database file to start from (it is read into memory). */
  from?: string;
  /** Called after each transaction commits, with the rows it changed (triggers' included). */
  committed?(rows: number): void;
}

export function memorySql(opts: MemoryOptions = {}): Sql {
  const db = new DatabaseSync(":memory:");

  if (opts.from !== undefined) {
    db.exec(`ATTACH DATABASE '${opts.from}' AS f`);

    const tables = db.prepare("SELECT name, sql FROM f.sqlite_master WHERE type = 'table'").all();

    for (const t of tables) {
      db.exec(String(t.sql));
      db.exec(`INSERT INTO main."${String(t.name)}" SELECT * FROM f."${String(t.name)}"`);
    }

    db.exec("DETACH DATABASE f");
  }

  const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()?.n ?? 0);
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
      const before = changes();

      db.exec("BEGIN");

      try {
        const result = await fn(tx);

        db.exec("COMMIT");
        opts.committed?.(changes() - before);

        return result;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }),
  };
}

/** A copy of `source` as it is now, as a host's fork of a database is (Rivet's actor fork). */
export async function forkSql(source: Sql): Promise<Sql> {
  const dir = mkdtempSync(join(tmpdir(), "grove-fork-"));

  try {
    await source.execute("VACUUM INTO ?", join(dir, "db"));

    return memorySql({ from: join(dir, "db") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What a query returned of objects' and deltas' stored bytes (`zh`, as hex): the most one query returned, and in all. */
export interface Reads {
  most: number;
  total: number;
}

export interface Counted {
  sql: Sql;
  reads: Reads;
}

/** `sql`, counting in `reads` the stored bytes each query returns. */
export function counted(sql: Sql, reads: Reads = { most: 0, total: 0 }): Counted {
  const count = <R extends Row>(rows: R[]) => {
    const n = rows.reduce((sum, r) => sum + ("zh" in r ? String(r.zh).length / 2 : 0), 0);

    reads.most = Math.max(reads.most, n);
    reads.total += n;

    return rows;
  };

  const wrap = (s: Sql): Sql => ({
    execute: async <R extends Row = Row>(q: string, ...p: SqlValue[]) => count(await s.execute<R>(q, ...p)),
    transaction: (fn) => s.transaction((tx) => fn(wrap(tx))),
  });

  return { sql: wrap(sql), reads };
}

/** `sql`, with `spy` seeing each statement and the rows it returned, in transactions too. */
export function spied(sql: Sql, spy: (q: string, rows: Row[]) => void): Sql {
  return {
    execute: async <R extends Row>(q: string, ...p: SqlValue[]) => {
      const rows = await sql.execute<R>(q, ...p);

      spy(q, rows);

      return rows;
    },
    transaction: (fn) => sql.transaction((tx) => fn(spied(tx, spy))),
  };
}

/** `sql`, with every statement that starts with `bad` failing, in transactions too. */
export function failing(sql: Sql, bad: string): Sql {
  return {
    execute: <R extends Row>(q: string, ...p: SqlValue[]) => (q.startsWith(bad) ? Promise.reject(new Error("disk I/O error")) : sql.execute<R>(q, ...p)),
    transaction: (fn) => sql.transaction((tx) => fn(failing(tx, bad))),
  };
}

export interface Gated {
  sql: Sql;
  /** Resolves once the first statement `match` names is waiting, before it runs. */
  reached: Promise<void>;
  release(): void;
}

/** `sql`, with the first statement `match` names, in a transaction or not, held until `release`. */
export function gated(sql: Sql, match: (q: string, params: SqlValue[]) => boolean): Gated {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let armed = true;

  const wrap = (s: Sql): Sql => ({
    execute: async <R extends Row>(q: string, ...p: SqlValue[]) => {
      if (armed && match(q, p)) {
        armed = false;
        reached.resolve();
        await gate.promise;
      }

      return s.execute<R>(q, ...p);
    },
    transaction: (fn) => s.transaction((tx) => fn(wrap(tx))),
  });

  return { sql: wrap(sql), reached: reached.promise, release: () => gate.resolve() };
}
