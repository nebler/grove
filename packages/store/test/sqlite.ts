import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Row, Sql, SqlValue } from "../src/sql.js";
import { fleetNeighbour } from "../../fleet/test/neighbour.js";

export interface MemoryOptions {
  from?: string;
  committed?(rows: number): void;
}

export const STATEMENTS_KEPT = 128;
export const KEPT_BOUND_BYTES = 16 << 10;

const plannedWhenRun = (query: string) => /^\s*EXPLAIN\b/i.test(query);

const boundBytes = (params: SqlValue[]) => params.reduce((n: number, v) => n + (v instanceof Uint8Array ? v.length : String(v).length), 0);

const changesSchema = (query: string) => /^\s*(CREATE|ALTER|DROP)\b/i.test(query);

interface Statements {
  all(query: string, params: SqlValue[]): Row[];
  forget(): void;
}

function statementsOf(db: DatabaseSync): Statements {
  const kept = new Map<string, StatementSync>();

  const prepared = (query: string, params: SqlValue[]) => {
    if (plannedWhenRun(query) || boundBytes(params) > KEPT_BOUND_BYTES) return db.prepare(query);

    const statement = kept.get(query) ?? db.prepare(query);

    kept.delete(query);
    kept.set(query, statement);

    const [oldest] = kept.keys();

    if (kept.size > STATEMENTS_KEPT && oldest !== undefined) kept.delete(oldest);

    return statement;
  };

  return {
    all: (query, params) => {
      // SAFETY: the caller names the SQL columns and node:sqlite returns values covered by Row.
      const rows = prepared(query, params).all(...params) as Row[];

      if (changesSchema(query)) kept.clear();

      return rows;
    },
    forget: () => kept.clear(),
  };
}

export function memorySql(opts: MemoryOptions = {}): Sql {
  return process.env.GROVE_FLEET === "1" ? fleetNeighbour(plainSql(opts)) : plainSql(opts);
}

function plainSql(opts: MemoryOptions): Sql {
  const db = new DatabaseSync(":memory:");

  if (opts.from !== undefined) {
    db.exec(`ATTACH DATABASE '${opts.from}' AS f`);

    const tables = db.prepare("SELECT name, sql FROM f.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();

    for (const t of tables) {
      db.exec(String(t.sql));
      db.exec(`INSERT INTO main."${String(t.name)}" SELECT * FROM f."${String(t.name)}"`);
    }

    if (db.prepare("SELECT 1 FROM f.sqlite_master WHERE name = 'sqlite_sequence'").get()) {
      db.exec("DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM f.sqlite_sequence");
    }

    for (const s of db.prepare("SELECT sql FROM f.sqlite_master WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL").all()) db.exec(String(s.sql));

    db.exec("DETACH DATABASE f");
  }

  const statements = statementsOf(db);
  const totalChanges = db.prepare("SELECT total_changes() AS n");
  const changes = () => Number(totalChanges.get()?.n ?? 0);
  let queue: Promise<void> = Promise.resolve();

  // SAFETY: the caller names the SQL columns and node:sqlite returns values covered by Row.
  const run = <R extends Row>(query: string, params: SqlValue[]) => statements.all(query, params) as R[];

  const tx: Sql = {
    execute: async <R extends Row = Row>(query: string, ...params: SqlValue[]) => run<R>(query, params),
    transaction: (fn) => fn(tx),
  };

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
        statements.forget();
        throw e;
      }
    }),
  };
}

export async function forkSql(source: Sql): Promise<Sql> {
  const dir = mkdtempSync(join(tmpdir(), "grove-fork-"));

  try {
    await source.execute("VACUUM INTO ?", join(dir, "db"));

    return memorySql({ from: join(dir, "db") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Reads {
  most: number;
  total: number;
}

export interface Counted {
  sql: Sql;
  reads: Reads;
}

export function counted(sql: Sql, reads: Reads = { most: 0, total: 0 }): Counted {
  const count = <R extends Row>(rows: R[]) => {
    const n = rows.reduce((sum, r) => sum + ("compressedHex" in r ? String(r.compressedHex).length / 2 : 0), 0);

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

export function failing(sql: Sql, bad: string): Sql {
  return {
    execute: <R extends Row>(q: string, ...p: SqlValue[]) => (q.startsWith(bad) ? Promise.reject(new Error("disk I/O error")) : sql.execute<R>(q, ...p)),
    transaction: (fn) => sql.transaction((tx) => fn(failing(tx, bad))),
  };
}

export interface Gated {
  sql: Sql;
  reached: Promise<void>;
  release(): void;
}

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
