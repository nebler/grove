import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Repository, type Row, type Sql, type SqlValue } from "grove-store";
import { sampleCommits } from "./sample.js";

const PAGE = 4096;
const FORKS = 30;
const dir = mkdtempSync(join(tmpdir(), "grove-pages-"));

function openSql(path: string) {
  const db = new DatabaseSync(path);
  let queue: Promise<void> = Promise.resolve();

  db.exec("PRAGMA page_size = 4096; PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF");

  // SAFETY: the caller names the SQL columns and node:sqlite returns values covered by Row.
  const execute = async <R extends Row = Row>(text: string, ...params: SqlValue[]) => db.prepare(text).all(...params) as R[];
  const tx: Sql = { execute, transaction: (fn) => fn(tx) };

  const sql: Sql = {
    execute,
    transaction: (fn) => {
      const done = queue.then(async () => {
        db.exec("BEGIN");

        try {
          const result = await fn(tx);

          db.exec("COMMIT");

          return result;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      });

      queue = done.then(() => undefined, () => undefined);

      return done;
    },
  };

  return { sql, close: () => db.close() };
}

const pagesOf = (path: string) => {
  const bytes = readFileSync(path);

  return Array.from({ length: bytes.length / PAGE }, (_, i) => bytes.subarray(i * PAGE, (i + 1) * PAGE));
};

const differing = (a: Buffer[], b: Buffer[]) => b.flatMap((page, i) => (a[i]?.equals(page) ? [] : [i]));
const kb = (pages: number) => Math.round((pages * PAGE) / 1024 * 10) / 10;

const template = join(dir, "template");
const source = openSql(template);
const origin = new Repository(source.sql);

await origin.init({ defaultBranch: "main" });

const { commit: start } = await origin.commit({ expect: null, message: "start", changes: sampleCommits(0)[0]?.files ?? {} });

if (process.argv[2] === "vacuum") await source.sql.execute("VACUUM");

source.close();

const first = pagesOf(template);
let finalPages = 0;
let everPages = 0;

for (let i = 0; i < FORKS; i++) {
  const path = join(dir, `fork${i}`);

  copyFileSync(template, path);

  const { sql, close } = openSql(path);
  const repo = new Repository(sql);
  const written = new Set<number>();
  let before = first;
  let tip = start;

  for (const { message, files } of sampleCommits(i).slice(1)) {
    tip = (await repo.commit({ expect: tip, message, changes: files })).commit;

    const now = pagesOf(path);

    for (const page of differing(before, now)) written.add(page);
    before = now;
  }

  close();
  finalPages += differing(first, before).length;
  everPages += written.size;
}

console.log(JSON.stringify({ templateKb: kb(first.length), forks: FORKS, differsFromTemplateKb: kb(finalPages / FORKS), everWrittenKb: kb(everPages / FORKS) }));

rmSync(dir, { recursive: true, force: true });
