import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { promisify } from "node:util";
import { Repository, type Row, type Sql, type SqlValue, silent } from "grove-store";
import { gitHttp } from "../src/git-http.js";
import { LIMITS } from "../../artifacts/src/limits.js";

const [source, branch = "main", clones = "10"] = process.argv.slice(2);

if (source === undefined) throw new Error("usage: serve-bench.ts <repository> [branch] [clones at once]");

const gc = globalThis.gc;

if (gc === undefined) throw new Error("run with node --expose-gc");

const MIB = 2 ** 20;
const KEPT_PARAMETER_BYTES = 16 << 10;
const SAMPLE_MS = 10;
const SETTLE_MS = 100;
const dir = mkdtempSync(join(tmpdir(), "grove-serve-bench-"));
const db = new DatabaseSync(join(dir, "repo.db"));
const prepared = new Map<string, StatementSync>();
let statements = 0;
let queue: Promise<unknown> = Promise.resolve();

db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -4096");

const changesSchema = (query: string) => /^\s*(CREATE|ALTER|DROP)\b/i.test(query);

const isLarge = (v: SqlValue) => (v instanceof Uint8Array ? v.length : String(v).length) > KEPT_PARAMETER_BYTES;

function statementOf(query: string, params: SqlValue[]): StatementSync {
  if (params.some(isLarge) || changesSchema(query)) return db.prepare(query);

  const statement = prepared.get(query) ?? db.prepare(query);

  prepared.set(query, statement);

  return statement;
}

const loopTurned = () => new Promise<void>((resolve) => setImmediate(resolve));

async function run<R extends Row>(query: string, params: SqlValue[]): Promise<R[]> {
  await loopTurned();
  statements++;

  // SAFETY: the store names the columns it selects and node:sqlite returns values covered by Row.
  const rows = statementOf(query, params).all(...params) as R[];

  if (changesSchema(query)) prepared.clear();

  return rows;
}

const inside: Sql = { execute: (q, ...p) => run(q, p), transaction: (fn) => fn(inside) };

function queued<T>(step: () => Promise<T>): Promise<T> {
  const done = queue.then(step);

  queue = done.catch(() => undefined);

  return done;
}

const sql: Sql = {
  execute: (q, ...p) => queued(() => run(q, p)),
  transaction: (fn) => queued(async () => {
    db.exec("BEGIN");

    try {
      const result = await fn(inside);

      db.exec("COMMIT");

      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }),
};

const repo = new Repository(sql, { limits: { ...LIMITS, maxPushBytes: 1 << 30, maxObjects: 1 << 20, maxPushInflatedBytes: 2 ** 34 }, log: silent });

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers = new Headers();

  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);

  // SAFETY: Node supports duplex: "half" for streaming request bodies, and takes its own web stream as one.
  const init = (req.method === "POST" ? { method: "POST", headers, body: Readable.toWeb(req), duplex: "half" } : { method: "GET", headers }) as RequestInit;
  const { response } = await gitHttp(repo, new Request(`http://localhost${req.url ?? "/"}`, init), { read: true, write: true });

  res.writeHead(response.status, Object.fromEntries(response.headers));

  if (response.body) for await (const chunk of response.body) if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve));

  res.end();
}

const server = createServer((req, res) => void answer(req, res).catch(() => res.destroy()));

function anonymousMiB(): number {
  if (process.platform !== "linux") return process.memoryUsage().rss / MIB;

  const kb = /RssAnon:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))?.[1];

  return Number(kb ?? 0) / 1024;
}

async function settled(): Promise<number> {
  for (let i = 0; i < 3; i++) {
    gc?.();
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }

  return anonymousMiB();
}

const exec = promisify(execFile);

async function git(...args: string[]): Promise<void> {
  await exec("git", args);
}

async function measured(name: string, work: () => Promise<void>): Promise<void> {
  const before = await settled();
  const ran = statements;
  let peak = before;
  const sampler = setInterval(() => void (peak = Math.max(peak, anonymousMiB())), SAMPLE_MS);
  const t = performance.now();

  try {
    await work();
  } finally {
    clearInterval(sampler);
  }

  const ms = performance.now() - t;

  console.log(`${name}: ${ms.toFixed(0)} ms, ${before.toFixed(0)} MiB before and ${Math.max(peak, anonymousMiB()).toFixed(0)} MiB at the peak, ${statements - ran} statements`);
}

await repo.init({ defaultBranch: "main" });

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

// SAFETY: a TCP server's address is an AddressInfo once it listens.
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ns/repo.git`;
const cloned = (to: string) => git("clone", "-q", "--bare", url, join(dir, to));

try {
  console.log(`${source} ${branch}, ${process.platform === "linux" ? "anonymous memory" : "resident memory"} of the store's process sampled every ${SAMPLE_MS} ms`);
  await measured("push", () => git("-C", source, "push", "-q", url, `${branch}:refs/heads/main`));
  await measured("clone", () => cloned("one.git"));
  await git("-C", join(dir, "one.git"), "fsck", "--strict", "--no-dangling");
  await measured(`${clones} clones at once`, async () => {
    await Promise.all(Array.from({ length: Number(clones) }, (_, i) => cloned(`many-${i}.git`)));
  });
  console.log(`settled: ${(await settled()).toFixed(0)} MiB`);
} finally {
  server.close();
  server.closeAllConnections();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
