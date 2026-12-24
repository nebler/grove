import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Sql } from "grove-store";
import { memorySql } from "grove-store/testing";
import { groupedSql } from "../src/group.js";

async function counted() {
  const inner = memorySql();
  const seen = { transactions: 0, refuseCommit: false };

  await inner.execute("CREATE TABLE t (v TEXT PRIMARY KEY)");

  const sql = groupedSql({
    execute: (text, ...params) => inner.execute(text, ...params),
    transaction: (work) => inner.transaction(async (tx) => {
      seen.transactions++;

      const value = await work(tx);

      if (seen.refuseCommit) throw new Error("the disk is full");

      return value;
    }),
  });

  return { sql, seen, stored: async () => (await inner.execute<{ v: string }>("SELECT v FROM t ORDER BY v")).map((r) => r.v) };
}

const insert = (v: string) => async (tx: Sql) => {
  await tx.execute("INSERT INTO t (v) VALUES (?)", v);

  return v;
};

const outcome = (p: Promise<string>) => p.then((v) => v, (e: Error) => `failed: ${e.message}`);

describe("transactions that arrive together", () => {
  it("commit once, and each gets its own answer", async () => {
    const { sql, seen, stored } = await counted();
    const names = Array.from({ length: 10 }, (_, i) => `v${i}`);

    assert.deepEqual(await Promise.all(names.map((v) => sql.transaction(insert(v)))), names);
    assert.deepEqual({ stored: await stored(), transactions: seen.transactions }, { stored: names, transactions: 1 });
  });

  it("fail one by one: what a failed one wrote is gone, and its neighbours' writes stay", async () => {
    const { sql, stored } = await counted();

    const answers = await Promise.all([
      outcome(sql.transaction(insert("a"))),
      outcome(sql.transaction(async (tx) => {
        await insert("half")(tx);
        throw new Error("changed its mind");
      })),
      outcome(sql.transaction(insert("a"))),
      outcome(sql.transaction(insert("b"))),
    ]);

    assert.deepEqual({ answers, stored: await stored() }, { answers: ["a", "failed: changed its mind", "failed: UNIQUE constraint failed: t.v", "b"], stored: ["a", "b"] });
  });

  it("all fail when the commit they share does, and the next ones commit", async () => {
    const { sql, seen, stored } = await counted();

    seen.refuseCommit = true;
    assert.deepEqual(await Promise.all(["a", "b"].map((v) => outcome(sql.transaction(insert(v))))), ["failed: the disk is full", "failed: the disk is full"]);
    seen.refuseCommit = false;
    assert.equal(await sql.transaction(insert("c")), "c");
    assert.deepEqual(await stored(), ["c"]);
  });
});

it("a statement a failed transaction sends after it ended is refused, not added to its neighbours'", async () => {
  const { sql, stored } = await counted();
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  let late: Promise<string> | undefined;

  await Promise.all([
    outcome(sql.transaction((tx) => {
      late = ended.then(() => insert("late")(tx));

      return Promise.reject(new Error("failed early"));
    })),
    sql.transaction(async (tx) => {
      end();
      await insert("b")(tx);

      return "b";
    }),
  ]);

  assert.deepEqual({ late: await outcome(late ?? Promise.resolve("none")), stored: await stored() }, { late: "failed: the transaction this statement belongs to has ended", stored: ["b"] });
});

it("a transaction is answered only after the commit that holds it", async () => {
  const { sql, stored } = await counted();
  const seen: string[][] = [];

  await Promise.all(["a", "b", "c"].map((v) => sql.transaction(insert(v)).then(async () => void seen.push(await stored()))));
  assert.deepEqual(seen, [["a", "b", "c"], ["a", "b", "c"], ["a", "b", "c"]]);
});
