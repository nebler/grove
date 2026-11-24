import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { Meter } from "../src/meter.js";
import { Gate, type Row, type Sql, type SqlValue, gateOf } from "../src/sql.js";

const SRC = join(import.meta.dirname, "../src");
const RAW = /\bexecute\b|node:sqlite/;

type Source = { path: string; text: string };

function sources(dir: string): Source[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => ({ path: relative(SRC, join(e.parentPath, e.name)), text: readFileSync(join(e.parentPath, e.name), "utf8") }));
}

function breaches(files: Source[]): string[] {
  return files.filter((f) => f.path !== "sql.ts").flatMap((f) => f.text.split("\n").flatMap((line, i) => (RAW.test(line) ? [`${f.path}:${i + 1}`] : [])));
}

interface Host {
  sql: Sql;
  ran: [string, SqlValue[]][];
}

function host(rows: Row[], seen: () => void = () => {}): Host {
  const ran: [string, SqlValue[]][] = [];

  const sql: Sql = {
    execute: async <R extends Row>(q: string, ...p: SqlValue[]) => {
      ran.push([q, p]);
      seen();

      // SAFETY: the stand-in host hands back the rows the test chose, as a host hands back whatever its database holds.
      return rows as R[];
    },
    transaction: (fn) => fn(sql),
  };

  return { sql, ran };
}

const meter = (bytes: number) => new Meter({ bytes, items: 0, reach: 0 });
const kind = (p: Promise<unknown>) => p.then(() => "ran", (e: Error) => e.constructor.name);

describe("the gate is the only way to SQLite", () => {
  it("no module of the store but the gate names the host's execute or node:sqlite", () => {
    assert.deepEqual(breaches(sources(SRC)), []);
  });

  it("a planted call of the host's execute outside the gate is found, with its line", () => {
    const planted = { path: "planted.ts", text: "export const all = (sql: Sql) =>\n  sql.execute(\"SELECT hex(z) FROM objects\");\n" };

    assert.deepEqual(breaches([...sources(SRC), planted]), ["planted.ts:2"]);
  });

  it("a gate holds the host's Sql where nothing outside it can reach it, and has no method but its four kinds of statement and a transaction", () => {
    const gate = gateOf(host([]).sql);

    assert.deepEqual({ own: Reflect.ownKeys(gate), methods: Object.getOwnPropertyNames(Gate.prototype).sort() }, {
      own: [],
      methods: ["charged", "constructor", "fixed", "page", "transaction", "write"],
    });
  });
});

describe("the gate checks what a host returns against the statement's declaration", () => {
  it("a fixed read whose value is wider than its column declares is refused: a body under a name that should hold a short value", async () => {
    assert.equal(await kind(gateOf(host([{ v: "z".repeat(4097) }]).sql).fixed("meta", "k")), "Error");
  });

  it("a fixed read with a column it does not declare is refused: a SELECT * that would bring the body", async () => {
    assert.equal(await kind(gateOf(host([{ oid: "a".repeat(40), z: "x" }]).sql).fixed("refByName", "refs/heads/main")), "Error");
  });

  it("a fixed read that returns more rows than it claims is refused, having asked for one more", async () => {
    const h = host([{ oid: "a".repeat(40) }, { oid: "b".repeat(40) }]);

    assert.deepEqual({ outcome: await kind(gateOf(h.sql).fixed("refByName", "refs/heads/main")), ran: h.ran }, {
      outcome: "Error",
      ran: [["SELECT oid FROM refs WHERE name = ? LIMIT 2", ["refs/heads/main"]]],
    });
  });

  it("a page that returns more rows than it declares is refused: two rows for the one a new pack's insert returns", async () => {
    assert.equal(await kind(gateOf(host([{ id: 1 }, { id: 2 }]).sql).page("newPack")), "Error");
  });

  it("a read whose first row has the declared number of columns under other names is refused", async () => {
    assert.equal(await kind(gateOf(host([{ body: "a".repeat(40) }]).sql).fixed("refByName", "refs/heads/main")), "Error");
  });

  it("a write that returns rows is refused", async () => {
    assert.equal(await kind(gateOf(host([{ one: 1 }]).sql).write("setMeta", "k", "v")), "Error");
  });

  it("a write of a VALUES list longer than it declares runs nothing", async () => {
    const h = host([]);
    const rows = Array.from({ length: 33 }, (_, i): [number, number, Uint8Array] => [1, i, new Uint8Array(1)]);

    assert.deepEqual({ outcome: await kind(gateOf(h.sql).write("writeChunks", rows)), ran: h.ran }, { outcome: "RangeError", ran: [] });
  });

  it("a read asked for more rows than its LIMIT holds runs nothing", async () => {
    const h = host([]);

    assert.deepEqual({ outcome: await kind(gateOf(h.sql).fixed("toSend", Array.from({ length: 401 }, (_, i) => String(i)))), ran: h.ran }, { outcome: "RangeError", ran: [] });
  });
});

describe("a charged read", () => {
  it("is charged its bound before the statement and keeps what its declaration says the rows hold", async () => {
    const m = meter(1 << 20);
    const left: number[] = [];
    const h = host([{ seq: 0, hex: "ab".repeat(10) }], () => void left.push(m.left("bytes")));

    await gateOf(h.sql).charged(m, "chunksBetween", 1, 0, 0);

    assert.deepEqual({ atStatement: left, after: m.left("bytes") }, { atStatement: [(1 << 20) - (256 << 10)], after: (1 << 20) - 10 });
  });

  it("that returns more stored bytes than it was charged is refused, and the meter is as it was: a reservation of one chunk cannot bring two", async () => {
    const m = meter(1 << 20);

    assert.deepEqual({ outcome: await kind(gateOf(host([{ seq: 0, hex: "ab".repeat(512 << 10) }]).sql).charged(m, "chunksBetween", 1, 0, 0)), left: m.left("bytes") }, {
      outcome: "RangeError",
      left: 1 << 20,
    });
  });

  it("whose rows pass its bound is refused as a limit, and the meter is as it was", async () => {
    const m = meter(1 << 20);
    const two = [{ seq: 0, hex: "" }, { seq: 1, hex: "" }];

    assert.deepEqual({ outcome: await kind(gateOf(host(two).sql).charged(m, "chunksBetween", 1, 0, 0)), left: m.left("bytes") }, { outcome: "LimitError", left: 1 << 20 });
  });

  it("that cannot get its charge runs no statement", async () => {
    const h = host([]);

    await assert.rejects(gateOf(h.sql).charged(meter(10), "chunksBetween", 1, 0, 0), LimitError);
    assert.deepEqual(h.ran, []);
  });
});
