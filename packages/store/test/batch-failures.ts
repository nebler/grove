import type { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { newRepo } from "./repos.js";
import { type MemoryOptions, memorySql } from "./sqlite.js";

export function killable(opts: MemoryOptions = {}) {
  const inner = memorySql(opts);
  let left = 0;

  const sql: Sql = {
    execute: (q, ...p) => inner.execute(q, ...p),
    transaction: (fn) => (left > 0 && --left === 0 ? Promise.reject(new Error("killed")) : inner.transaction(fn)),
  };

  return { sql, arm: (n: number) => (left = n) };
}

interface Case {
  sql: Sql;
  arm(n: number): void;
  run(repo: Repository): Promise<void>;
  whole(repo: Repository): Promise<void>;
  check(repo: Repository): Promise<void>;
}

export async function failAtEach(make: () => Promise<Case>): Promise<number> {
  for (let n = 1; ; n++) {
    const c = await make();
    const started = await newRepo(c.sql);
    let failed = false;

    c.arm(n);

    try {
      await c.run(started);
    } catch (e) {
      if (!(e instanceof Error && e.message.includes("killed"))) throw e;

      failed = true;
    }

    c.arm(0);

    if (failed) {
      await c.whole(await newRepo(c.sql));
      await c.run(await newRepo(c.sql));
    }

    await c.check(await newRepo(c.sql));

    if (!failed) return n - 1;
  }
}
