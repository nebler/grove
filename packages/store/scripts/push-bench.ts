import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LIMITS } from "../../artifacts/src/limits.js";
import { FLUSH, pkt } from "../src/format/requests.js";
import { gitHttp } from "../src/git-http.js";
import { Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import type { Log } from "../src/seams.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";

const [repository, flag] = process.argv.slice(2);

if (repository === undefined) throw new Error("usage: push-bench.ts <repository> [--past-the-meter]");

const PIECE = 64 << 10;
const head = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"]).toString().trim();
const pack = execFileSync("git", ["-C", repository, "pack-objects", "--revs", "--delta-base-offset", "--stdout", "-q"], { input: `${head}\n`, maxBuffer: 2 ** 31 });
const body = Buffer.concat([pkt(`${"0".repeat(40)} ${head} refs/heads/main\0report-status ofs-delta\n`), FLUSH, pack]);
const dir = mkdtempSync(join(tmpdir(), "grove-push-bench-"));
const db = new DatabaseSync(join(dir, "repo.db"));
const counts = { statements: 0, readBacks: 0 };
let queue: Promise<unknown> = Promise.resolve();

const run = <R extends Row>(query: string, params: SqlValue[]): R[] => {
  counts.statements++;

  if (/^SELECT .*pack_chunks/s.test(query)) counts.readBacks++;

  // SAFETY: the store names the columns it selects and node:sqlite returns values covered by Row.
  return db.prepare(query).all(...params) as R[];
};

const inside: Sql = { execute: async (q, ...p) => run(q, p), transaction: (fn) => fn(inside) };

const queued = <T>(step: () => Promise<T>): Promise<T> => {
  const done = queue.then(step);

  queue = done.catch(() => undefined);

  return done;
};

const sql: Sql = {
  execute: (q, ...p) => queued(async () => run(q, p)),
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

const logged: string[] = [];
let slicesWhileStoring = 0;

const log: Log = {
  info: (m, f) => {
    if (m === "push stored") slicesWhileStoring = counts.readBacks;

    logged.push(`${m} ${JSON.stringify(f)}`);
  },
  warn: (m, f) => void logged.push(`${m} ${JSON.stringify(f)}`),
};

const repo = new Repository(sql, { limits: { ...LIMITS, maxPushBytes: 1 << 30, maxObjects: 1 << 20 }, log });

async function* pieces(bytes: Buffer): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += PIECE) yield new Uint8Array(bytes.subarray(at, at + PIECE));
}

function streamOf(bytes: Buffer): ReadableStream<Uint8Array> {
  let at = 0;

  return new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (at >= bytes.length) return ctl.close();

      ctl.enqueue(new Uint8Array(bytes.subarray(at, at + PIECE)));
      at += PIECE;
    },
  });
}

const held = () => {
  const m = process.memoryUsage();

  return m.heapUsed + m.external + m.arrayBuffers;
};

await repo.init({ defaultBranch: "main" });

globalThis.gc?.();

const start = held();
let peak = start;
const sampler = setInterval(() => void (peak = Math.max(peak, held())), 10);
const t = performance.now();

async function pushed(): Promise<string | undefined> {
  if (flag === "--past-the-meter") return (await repo.receive(pieces(pack), [{ name: "refs/heads/main", expect: null, to: head }], new Meter({ bytes: 2 ** 33, items: 1 << 20, reach: 0 }))).unpack;

  // SAFETY: Node supports duplex: "half" for streaming request bodies.
  const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", body: streamOf(body), duplex: "half" } as RequestInit);

  return (await gitHttp(repo, request, { read: true, write: true })).push?.unpack;
}

function report(unpack: string | undefined, ms: number): string[] {
  clearInterval(sampler);
  db.close();
  rmSync(dir, { recursive: true, force: true });

  return [
    `${repository}: a pack of ${(pack.length / 2 ** 20).toFixed(1)} MiB, ${pack.readUInt32BE(8)} objects, fed ${PIECE >> 10} KiB at a time`,
    `  ${unpack}: ${ms.toFixed(0)} ms, heap + external + array buffers ${((peak - start) / 2 ** 20).toFixed(0)} MiB over the start at the peak, ${counts.statements} statements, ${slicesWhileStoring} of them read-backs while storing and ${counts.readBacks - slicesWhileStoring} slices for the check`,
    ...logged.map((line) => `  ${line}`),
  ];
}

const unpack = await pushed();

for (const line of report(unpack, performance.now() - t)) console.log(line);
