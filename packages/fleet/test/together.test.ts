import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Sql, SqlValue } from "grove-store";
import { memorySql } from "grove-store/testing";
import { Fleet } from "../src/index.js";
import { groupedSql } from "../src/group.js";
import { withLiterals } from "../src/together.js";
import { type Trips, runningSeveral } from "./several.js";

const outcome = (p: Promise<string>) => p.then((v) => v, (e: Error) => `failed: ${e.message}`);
const EVERY_KIND: SqlValue[] = ["", "it's; ?1 -- \"x\"", "x'00'", "$& $1 \\", "two\nlines", "żółć 🦀", 0, -1, 7, Number.MAX_SAFE_INTEGER, -5n, 999_999_999_999_999_999n, null, Buffer.from([0, 39, 59, 63, 255]), new Uint8Array([1, 2, 3, 4]).subarray(1, 3)];

async function table() {
  const inner = memorySql();
  const trips: Trips = { sent: [] };

  await inner.execute("CREATE TABLE fleet_t (v TEXT PRIMARY KEY)");

  const sql = groupedSql(runningSeveral(inner, trips));

  await sql.transaction(async () => undefined);
  trips.sent = [];

  return { sql, trips, stored: async () => (await inner.execute<{ v: string }>("SELECT v FROM fleet_t ORDER BY v")).map((r) => r.v) };
}

const insert = (tx: Sql, v: string) => tx.execute("INSERT INTO fleet_t (v) VALUES (?1)", v);
const count = async (tx: Sql) => Number((await tx.execute("SELECT count(*) AS n FROM fleet_t WHERE v <> ?1", "none"))[0]?.n);

describe("writes of a transaction that go with its next read", () => {
  it("a read sees every write before it, in one trip, and the writes after it go with the savepoint's end", async () => {
    const { sql, trips, stored } = await table();

    const seen = await sql.transaction(async (tx) => {
      await insert(tx, "a");
      await insert(tx, "b");

      const both = await count(tx);

      await insert(tx, "c");

      return both;
    });

    assert.deepEqual({ seen, stored: await stored(), trips: trips.sent }, {
      seen: 2,
      stored: ["a", "b", "c"],
      trips: [
        ["SAVEPOINT grouped", "INSERT INTO fleet_t (v) VALUES ('a')", "INSERT INTO fleet_t (v) VALUES ('b')", "SELECT count(*) AS n FROM fleet_t WHERE v <> 'none'"],
        ["INSERT INTO fleet_t (v) VALUES ('c')", "RELEASE grouped"],
      ],
    });
  });

  it("reads started together, after a write nobody waited for, all see it", async () => {
    const { sql } = await table();

    assert.deepEqual(await sql.transaction(async (tx) => {
      void insert(tx, "a");

      return Promise.all([count(tx), count(tx), count(tx)]);
    }), [1, 1, 1]);
  });

  it("a write that fails undoes its transaction alone, whether a read, the end or nobody hears of it", async () => {
    const { sql, stored } = await table();

    const answers = await Promise.all([
      outcome(sql.transaction(async (tx) => {
        await insert(tx, "a");

        return "a";
      })),
      outcome(sql.transaction(async (tx) => {
        await insert(tx, "read");
        await insert(tx, "a");

        return String(await count(tx));
      })),
      outcome(sql.transaction(async (tx) => {
        await insert(tx, "end");
        await insert(tx, "a");

        return "never";
      })),
      outcome(sql.transaction(async (tx) => {
        await insert(tx, "caught");
        await insert(tx, "a");
        await count(tx).catch(() => 0);
        await insert(tx, "after");

        return "never";
      })),
      outcome(sql.transaction(async (tx) => {
        await insert(tx, "b");

        return "b";
      })),
    ]);

    const refused = "failed: UNIQUE constraint failed: fleet_t.v";

    assert.deepEqual({ answers, stored: await stored() }, { answers: ["a", refused, refused, refused, "b"], stored: ["a", "b"] });
  });

  it("a transaction that gives up before its first trip sends nothing, and after one takes back what it sent", async () => {
    const { sql, trips, stored } = await table();

    const early = await outcome(sql.transaction(async (tx) => {
      await insert(tx, "early");
      throw new Error("changed its mind");
    }));

    const sentEarly = trips.sent.length;

    const late = await outcome(sql.transaction(async (tx) => {
      await insert(tx, "late");
      await count(tx);
      await insert(tx, "later");
      throw new Error("changed its mind");
    }));

    assert.deepEqual({ early, sentEarly, late, stored: await stored() }, { early: "failed: changed its mind", sentEarly: 0, late: "failed: changed its mind", stored: [] });
  });

  it("a statement of the host's own runs alone, after the writes before it, and answers with its own error", async () => {
    const { sql, trips } = await table();

    await sql.execute("CREATE TABLE host (v TEXT PRIMARY KEY)");

    const answer = await sql.transaction(async (tx) => {
      await insert(tx, "a");
      await tx.execute("INSERT INTO host (v) SELECT v FROM fleet_t");

      return outcome(tx.execute("INSERT INTO host (v) VALUES (?)", "a").then(() => "stored"));
    });

    assert.deepEqual({ answer, first: trips.sent.slice(0, 2) }, {
      answer: "failed: UNIQUE constraint failed: host.v",
      first: [["SAVEPOINT grouped", "INSERT INTO fleet_t (v) VALUES ('a')"], ["INSERT INTO host (v) SELECT v FROM fleet_t"]],
    });
  });
});

const asRivetBinds = (value: SqlValue) => (Number.isInteger(value) ? BigInt(String(value)) : value);

it("a value written into a statement is the value a parameter would be", async () => {
  const sql = memorySql();
  const text = "SELECT quote(?1) AS v, typeof(?1) AS kind, '?1' AS quoted, ?2 AS second";

  for (const value of EVERY_KIND) {
    const alone = withLiterals({ text, params: [value, "second"] });

    assert.ok(alone !== undefined && !alone.replaceAll("'?1'", "").includes("?2"), String(value));
    assert.deepEqual(await sql.execute(alone), await sql.execute(text, asRivetBinds(value), "second"), alone);
  }
});

it("a value that cannot be written into a statement, or is large, stays a parameter", () => {
  for (const value of [Buffer.alloc(0), "a\0b", 1.5, Number.NaN, 2 ** 60, 2n ** 62n, Buffer.alloc(33 << 10), "x".repeat(65 << 10)]) assert.equal(withLiterals({ text: "SELECT ?1", params: [value] }), undefined);
  assert.equal(withLiterals({ text: "SELECT ?1, ?2", params: ["only one"] }), undefined);
});

async function edited(sql: Sql) {
  const fleet = new Fleet(sql);

  await fleet.migrate();

  const repo = await fleet.create("a");
  const at = { seconds: 1_700_000_000 };
  const { commit } = await repo.commit({ expect: null, message: "it's; one", changes: { "a b';.txt": "one\n", "src/b.ts": "two\n" }, time: at });
  const next = await repo.commit({ expect: commit, message: "two", changes: { "src/b.ts": "three\n", "big.bin": Buffer.alloc(200_000, "x1y2z3") }, time: at });

  return { tip: next.commit, read: Buffer.from((await repo.read("main", "a b';.txt")) ?? []).toString(), fleet, repo };
}

it("a small commit takes at most 8 trips, and a database that runs one statement a call stores the same commits", async () => {
  const trips: Trips = { sent: [] };
  const together = await edited(runningSeveral(memorySql(), trips));

  trips.sent = [];
  await together.repo.commit({ expect: together.tip, message: "three", changes: { "src/b.ts": "four\n" } });
  assert.ok(trips.sent.length <= 8, JSON.stringify(trips.sent.map((t) => t.length)));

  const oneByOne = await edited(memorySql());

  assert.deepEqual([together.tip, together.read], [oneByOne.tip, oneByOne.read]);
  assert.equal(together.read, "one\n");
});
