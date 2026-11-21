import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { Admission, worstCase } from "../src/admission.js";
import { FLUSH, pkt } from "../src/format/requests.js";
import { gitHttp } from "../src/git-http.js";
import { Repository } from "../src/repository.js";
import type { Limits } from "../src/seams.js";
import type { Row, Sql, SqlValue } from "../src/sql.js";

const MIB = 1 << 20;
const CONCURRENCY = 15;
const DEFAULT_BUDGET_MIB = 3072;
const LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };

function fileSql(path: string): Sql {
  const db = new DatabaseSync(path);

  db.exec("PRAGMA cache_size = 1024; PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;");

  let queue: Promise<void> = Promise.resolve();

  const run = <R extends Row>(query: string, params: SqlValue[]) => {
    // SAFETY: callers specify their own SQL column shapes; node:sqlite returns matching primitives.
    return db.prepare(query).all(...params) as R[];
  };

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

const oidOf = (type: string, data: Buffer) => createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");

function entryHead(kind: number, size: number): Buffer {
  const out = [(kind << 4) | (size & 15)];

  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    out[out.length - 1] = (out.at(-1) ?? 0) | 0x80;
    out.push(rest & 0x7f);
  }

  return Buffer.from(out);
}

function makePack(entries: Buffer[]): Buffer {
  const head = Buffer.alloc(12);

  head.write("PACK");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);

  const body = Buffer.concat([head, ...entries]);

  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

function buildMaxPackBody(path: string): number {
  const blobSize = 31 * MIB + 512 * 1024;
  const b1 = randomBytes(blobSize);
  const b2 = randomBytes(blobSize);
  const o1 = oidOf("blob", b1);
  const o2 = oidOf("blob", b2);

  const tree = Buffer.concat([
    Buffer.from("100644 a.bin\0"),
    Buffer.from(o1, "hex"),
    Buffer.from("100644 b.bin\0"),
    Buffer.from(o2, "hex"),
  ]);

  const treeOid = oidOf("tree", tree);
  const commit = Buffer.from(`tree ${treeOid}\nauthor a <a@a> 0 +0000\ncommitter a <a@a> 0 +0000\n\nmax pack\n`);
  const commitOid = oidOf("commit", commit);
  const whole = (kind: number, data: Buffer) => Buffer.concat([entryHead(kind, data.length), deflateSync(data, { level: 0 })]);
  const pack = makePack([whole(3, b1), whole(3, b2), whole(2, tree), whole(1, commit)]);
  const line = `${"0".repeat(40)} ${commitOid} refs/heads/main\0report-status\n`;
  const body = Buffer.concat([pkt(line), FLUSH, pack]);

  writeFileSync(path, body);

  return body.length;
}

async function runChild(packFile: string, mode: string) {
  const dbDir = mkdtempSync(join(tmpdir(), "grove-rss-db-"));

  try {
    const budgetBytes = mode === "none" ? null : Number(mode) * MIB;
    const admission = budgetBytes === null ? undefined : new Admission(budgetBytes);

    const repos = await Promise.all(
      Array.from({ length: CONCURRENCY }, async (_, i) => {
        const repo = new Repository(fileSql(join(dbDir, `r${i}.sqlite`)), admission === undefined ? { limits: LIMITS } : { limits: LIMITS, admission });

        await repo.init({ defaultBranch: "main" });

        return repo;
      }),
    );

    const beforeMaxRss = process.resourceUsage().maxRSS;
    const started = performance.now();
    let ok = 0;
    let busy = 0;
    let other = 0;

    await Promise.all(
      repos.map(async (repo) => {
        // SAFETY: Readable.toWeb produces a WHATWG ReadableStream accepted by Node's undici Request.
        const body = Readable.toWeb(createReadStream(packFile, { highWaterMark: 256 * 1024 })) as ReadableStream<Uint8Array>;
        // SAFETY: Node's undici Request accepts duplex: "half" for streaming bodies, omitted from lib.dom types.
        const req = new Request("http://x/r.git/git-receive-pack", { method: "POST", body, duplex: "half" } as RequestInit);
        const { response, push } = await gitHttp(repo, req, { read: true, write: true });

        await response.arrayBuffer();

        if (push?.unpack === "ok") ok++;
        else if (push?.unpack.includes("server busy")) busy++;
        else other++;
      }),
    );

    const elapsedMs = Math.round(performance.now() - started);
    const afterMaxRss = process.resourceUsage().maxRSS;

    console.log(JSON.stringify({
      mode,
      budgetMiB: budgetBytes === null ? null : Math.round(budgetBytes / MIB),
      packMiB: Number((statSync(packFile).size / MIB).toFixed(2)),
      pushWorstCaseMiB: Math.round(worstCase("push", LIMITS) / MIB),
      concurrency: CONCURRENCY,
      ok,
      busy,
      other,
      beforeMaxRssMiB: Math.round(beforeMaxRss / 1024),
      peakMaxRssMiB: Math.round(afterMaxRss / 1024),
      elapsedMs,
    }));
  } finally {
    rmSync(dbDir, { recursive: true, force: true });
  }
}

function runParent() {
  const dir = mkdtempSync(join(tmpdir(), "grove-rss-"));
  const packFile = join(dir, "max-pack.bin");

  try {
    const size = buildMaxPackBody(packFile);

    console.log(`Built max-pack: ${(size / MIB).toFixed(2)} MiB`);

    for (const mode of ["none", String(DEFAULT_BUDGET_MIB), "1056"]) {
      const out = execFileSync("npx", ["tsx", fileURLToPath(import.meta.url), "--child", packFile, mode], {
        cwd: fileURLToPath(new URL("../../..", import.meta.url)),
        maxBuffer: 16 * MIB,
      });

      console.log(out.toString().trim().split("\n").at(-1));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);

if (args[0] === "--child" && args[1] !== undefined && args[2] !== undefined) await runChild(args[1], args[2]);
else runParent();
