import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Repository, type Row, type Sql, type SqlValue, defaultLimits, silent } from "grove-store";
import { gitHttp } from "../../src/git-http.js";
import type { Host, MemoryWindow, Served } from "./served.js";

const KEPT_PARAMETER_BYTES = 16 << 10;

const isLarge = (v: SqlValue) => (v instanceof Uint8Array ? v.length : String(v).length) > KEPT_PARAMETER_BYTES;

const changesSchema = (query: string) => /^\s*(CREATE|ALTER|DROP)\b/i.test(query);

class Database {
  readonly #file: string;
  readonly #roundTripMs: number;
  readonly #sleeper = new Int32Array(new SharedArrayBuffer(4));
  readonly #prepared = new Map<string, StatementSync>();
  #db: DatabaseSync;
  #queue: Promise<unknown> = Promise.resolve();
  statements = 0;

  constructor(file: string, roundTripMs: number) {
    this.#file = file;
    this.#roundTripMs = roundTripMs;
    this.#db = this.#opened();
  }

  #opened(): DatabaseSync {
    const db = new DatabaseSync(this.#file);

    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");

    return db;
  }

  #statement(query: string, params: SqlValue[]): StatementSync {
    if (params.some(isLarge) || changesSchema(query)) return this.#db.prepare(query);

    const statement = this.#prepared.get(query) ?? this.#db.prepare(query);

    this.#prepared.set(query, statement);

    return statement;
  }

  #run<R extends Row>(query: string, params: SqlValue[]): R[] {
    this.statements++;

    if (this.#roundTripMs > 0) Atomics.wait(this.#sleeper, 0, 0, this.#roundTripMs);

    // SAFETY: the store names the columns it selects and node:sqlite returns values covered by Row.
    const rows = this.#statement(query, params).all(...params) as R[];

    if (changesSchema(query)) this.#prepared.clear();

    return rows;
  }

  #queued<T>(step: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(step);

    this.#queue = done.catch(() => undefined);

    return done;
  }

  readonly #inside: Sql = { execute: async (q, ...p) => this.#run(q, p), transaction: (fn) => fn(this.#inside) };

  readonly sql: Sql = {
    execute: (q, ...p) => this.#queued(async () => this.#run(q, p)),
    transaction: (fn) => this.#queued(async () => {
      this.#db.exec("BEGIN");

      try {
        const result = await fn(this.#inside);

        this.#db.exec("COMMIT");

        return result;
      } catch (e) {
        this.#db.exec("ROLLBACK");
        throw e;
      }
    }),
  };

  reopen() {
    this.#prepared.clear();
    this.#db.close();
    this.#db = this.#opened();
  }

  bytesInUse(): number {
    const pragma = (name: string) => Number(Object.values(this.#db.prepare(`PRAGMA ${name}`).get() ?? {})[0] ?? 0);

    return (pragma("page_count") - pragma("freelist_count")) * pragma("page_size");
  }
}

const repositoryOn = (db: Database) => new Repository(db.sql, { limits: defaultLimits, log: silent });

async function served(dir: string, name: string, roundTripMs: number): Promise<Served> {
  const db = new Database(join(dir, `${name}.db`), roundTripMs);
  let repo = repositoryOn(db);

  await repo.init({ defaultBranch: "main" });

  return {
    async answer(req: IncomingMessage, res: ServerResponse) {
      const headers = new Headers();

      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);

      // SAFETY: Node supports duplex: "half" for streaming request bodies, and takes its own web stream as one.
      const init = (req.method === "POST" ? { method: "POST", headers, body: Readable.toWeb(req), duplex: "half" } : { method: "GET", headers }) as RequestInit;
      const { response } = await gitHttp(repo, new Request(`http://localhost${req.url ?? "/"}`, init), { read: true, write: true });

      res.writeHead(response.status, Object.fromEntries(response.headers));

      if (response.body) for await (const chunk of response.body) if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve));

      res.end();
    },
    async read(commit, path) {
      const bytes = await repo.read(commit, path);

      if (bytes === null) throw new Error(`${path} is missing at ${commit}`);

      return bytes.length;
    },
    async collect() {
      const done = await repo.gc();

      if ("deferred" in done) throw new Error(`gc was deferred: ${done.deferred}`);

      return { again: done.repacked + done.deleted > 0 && await repo.needsGc() };
    },
    async restart() {
      db.reopen();
      repo = repositoryOn(db);
    },
    storedBytes: async () => db.bytesInUse(),
    statements: () => db.statements,
  };
}

const residentPeakMiB = () => (process.platform === "linux"
  ? Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? 0) / 1024
  : process.resourceUsage().maxRSS / 1024);

const memory: MemoryWindow = {
  open() {
    if (process.platform === "linux") writeFileSync("/proc/self/clear_refs", "5");
  },
  close: residentPeakMiB,
};

export const groveHost = (dir: string, roundTripMs: number): Host => ({ memory, open: (name) => served(dir, name, roundTripMs) });
