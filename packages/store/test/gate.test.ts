import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { Meter } from "../src/meter.js";
import { Gate, type Row } from "../src/sql.js";
import { memorySql, spied } from "./sqlite.js";

const SRC = join(import.meta.dirname, "../src");
const GATE = "sql.ts";
const RAW = /\bexecute\b|node:sqlite/;

type Source = { path: string; text: string };

function sources(dir: string): Source[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => ({ path: relative(SRC, join(e.parentPath, e.name)), text: readFileSync(join(e.parentPath, e.name), "utf8") }));
}

function breaches(files: Source[]): string[] {
  return files.filter((f) => f.path !== GATE).flatMap((f) => f.text.split("\n").flatMap((line, i) => (RAW.test(line) ? [`${f.path}:${i + 1}`] : [])));
}

const statements = () => {
  const seen: string[] = [];

  return { seen, gate: new Gate(spied(memorySql(), (q) => void seen.push(q))) };
};

const meter = (bytes: number) => new Meter({ bytes, items: 0, reach: 0 });

describe("the gate is the only way to SQLite", () => {
  it("no module of the store but the gate names the host's execute or node:sqlite", () => {
    assert.deepEqual(breaches(sources(SRC)), []);
  });

  it("a planted call of the host's execute outside the gate is found, with its line", () => {
    const planted = { path: "planted.ts", text: "export const all = (sql: Sql) =>\n  sql.execute(\"SELECT hex(z) FROM objects\");\n" };

    assert.deepEqual(breaches([...sources(SRC), planted]), ["planted.ts:2"]);
  });
});

describe("the gate's refusals", () => {
  it("a fixed or paged read of stored bytes, or of more than 4,096 rows, is refused before any statement runs", async () => {
    const { seen, gate } = statements();
    const refused = (p: Promise<Row[]>) => p.then(() => "ran", (e: Error) => e.constructor.name);

    const outcomes = [
      await refused(gate.fixedText(1, "SELECT hex(z) FROM objects WHERE oid = ?", "a")),
      await refused(gate.pageText(10, "SELECT o.z FROM objects o")),
      await refused(gate.pageText(4097, "SELECT oid FROM objects")),
    ];

    assert.deepEqual({ outcomes, seen }, { outcomes: ["RangeError", "RangeError", "RangeError"], seen: [] });
  });

  it("a write that would return rows is refused before it runs", async () => {
    const { seen, gate } = statements();
    const refused = (p: Promise<void>) => p.then(() => "ran", (e: Error) => e.constructor.name);

    assert.deepEqual({ outcomes: [await refused(gate.writeText("SELECT 1")), await refused(gate.writeText("INSERT INTO t VALUES (1) RETURNING 1"))], seen }, { outcomes: ["RangeError", "RangeError"], seen: [] });
  });

  it("a fixed read that returns more rows than it claims fails, having asked for one row more", async () => {
    const { seen, gate } = statements();

    await assert.rejects(gate.fixedText(1, "SELECT 1 UNION ALL SELECT 2"), /bounded by 1 rows returned more/);
    assert.deepEqual(seen, ["SELECT 1 UNION ALL SELECT 2 LIMIT 2"]);
  });

  it("a charged read reserves its bound before the statement and keeps what it used", async () => {
    const m = meter(100);
    const left: number[] = [];
    const gate = new Gate(spied(memorySql(), () => void left.push(m.left("bytes"))));

    await gate.chargedText(m, { rows: 2, bytes: 60, used: (rows) => 10 * rows.length }, "SELECT 1 UNION ALL SELECT 2");

    assert.deepEqual({ atStatement: left, after: m.left("bytes") }, { atStatement: [40], after: 80 });
  });

  it("a charged read whose rows pass its bound is refused as a limit, and the meter is as it was", async () => {
    const m = meter(100);

    await assert.rejects(new Gate(memorySql()).chargedText(m, { rows: 1, bytes: 50 }, "SELECT 1 UNION ALL SELECT 2"), LimitError);
    assert.equal(m.left("bytes"), 100);
  });

  it("a charged read that cannot get its reservation runs no statement", async () => {
    const { seen, gate } = statements();

    await assert.rejects(gate.chargedText(meter(10), { rows: 1, bytes: 11 }, "SELECT 1"), LimitError);
    assert.deepEqual(seen, []);
  });
});
