import assert from "node:assert/strict";
import ts from "typescript";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { Meter } from "../src/meter.js";
import { Gate, type LentSql, type Row, type Sql, type SqlValue, gateOf } from "../src/sql.js";
import { type Compiled, compiled, each, lineOf, optionsOf } from "./source-types.js";

const inType = (n: ts.Node): boolean => n.parent !== undefined && (ts.isTypeNode(n.parent) || inType(n.parent));

function holdsRaw(c: Compiled, n: ts.Node, raw: ts.Type): boolean {
  if (ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) {
    const alias = c.checker.getSymbolAtLocation(n.name);
    const symbol = alias && c.checker.getAliasedSymbol(alias);

    if (!symbol) return true;

    const types = [
      ...(symbol.flags & ts.SymbolFlags.Type ? [c.checker.getDeclaredTypeOfSymbol(symbol)] : []),
      ...(symbol.flags & ts.SymbolFlags.Value ? [c.checker.getTypeOfSymbol(symbol)] : []),
    ];

    return types.length === 0 || types.some((t) => c.checker.isTypeAssignableTo(t, raw));
  }

  const value = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)
    || (ts.isIdentifier(n) && !inType(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !ts.isImportSpecifier(n.parent) && !ts.isExportSpecifier(n.parent) && !ts.isImportClause(n.parent));

  const type = value ? c.checker.getTypeAtLocation(n) : undefined;

  return type !== undefined && !(type.flags & ts.TypeFlags.Never) && c.checker.isTypeAssignableTo(type, raw);
}

function rawHandles(c: Compiled): string[] {
  const gate = c.files.find((f) => f.path === "sql.ts")?.file;
  const module = gate && c.checker.getSymbolAtLocation(gate);
  const sql = module && c.checker.getExportsOfModule(module).find((s) => s.name === "Sql");

  if (!sql) throw new Error("sql.ts exports no Sql");

  const raw = c.checker.getDeclaredTypeOfSymbol(sql);
  const out = new Set<string>();

  const handedToTheGate = (n: ts.Node): boolean =>
    ts.isConstructorDeclaration(n) ? ts.isClassDeclaration(n.parent) && n.parent.name?.text === "Repository" : n.parent !== undefined && handedToTheGate(n.parent);

  for (const { path, file } of c.files) {
    if (path === "sql.ts" || path === "index.ts") continue;

    each(file, (n) => {
      const sqlite = ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === "node:sqlite";
      const named = (ts.isIdentifier(n) && n.text === "execute") || (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "execute");
      const typed = holdsRaw(c, n, raw) && !(path === "repository.ts" && handedToTheGate(n));

      if (sqlite || named || typed) out.add(`${path}:${lineOf(file, n)}`);
    });
  }

  return [...out];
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
  it("no module of the store but the gate and the public entry has a value of the host's Sql type, however it was imported, but the Repository constructor that hands it to gateOf; none names execute or imports node:sqlite", () => {
    assert.deepEqual(rawHandles(compiled()), []);
  });

  it("a planted module that imports Sql through the public entry and calls execute spelled with an escape is found, as is one that takes the type as gateOf's parameter", () => {
    const planted = [
      { path: "planted.ts", text: 'import type { Row, Sql } from "./index.js";\nexport const read = (sql: Sql): Promise<Row[]> => sql.ex\\u0065cute("SELECT hex(z) FROM objects");\n' },
      { path: "aliased.ts", text: 'import { gateOf } from "./sql.js";\nexport const raw = (sql: Parameters<typeof gateOf>[0]) => sql.transaction(async () => 1);\n' },
    ];

    assert.deepEqual(rawHandles(compiled(planted)).sort(), ["aliased.ts:2", "planted.ts:1", "planted.ts:2"]);
  });

  it("a planted host typed as an intersection with the host's Sql, read with a bracket, is found by what it can do, not by its name", () => {
    const planted = [{
      path: "derived.ts",
      text: 'import { gateOf } from "./sql.js";\ntype Host = Parameters<typeof gateOf>[0] & { tag: string };\nexport const read = (sql: Host) => sql["execute"]("SELECT 1");\n',
    }];

    assert.deepEqual(rawHandles(compiled(planted)).sort(), ["derived.ts:2", "derived.ts:3"]);
  });

  it("a tsconfig the compiler cannot read whole fails the guards with its diagnostic, an unknown option among them", () => {
    assert.throws(() => optionsOf(JSON.stringify({ compilerOptions: { strict: true, strictTypo: true } })), /Unknown compiler option 'strictTypo'/);
  });

  it("a program that does not resolve fails the guards with its diagnostic, so nothing can pass them as an unknown type", () => {
    const planted = [{ path: "unresolved.ts", text: 'import { Missing } from "./missing.js";\nexport const held = new Missing();\n' }];

    assert.throws(() => compiled(planted), /unresolved\.ts.*Cannot find module '\.\/missing\.js'/s);
  });

  it("a gate holds the host's Sql where nothing outside it can reach it, and has no method but its four kinds of statement, a transaction and the lending of a transaction's handle to the host's own code", () => {
    const gate = gateOf(host([]).sql);

    assert.deepEqual({ own: Reflect.ownKeys(gate), methods: Object.getOwnPropertyNames(Gate.prototype).sort() }, {
      own: [],
      methods: ["charged", "constructor", "fixed", "lend", "page", "transaction", "write"],
    });
  });

  it("a gate outside a transaction lends the host nothing, and a transaction's gate lends statements that run on that transaction's handle alone", async () => {
    const outer = host([]);
    const inner = host([]);
    const sql: Sql = { ...outer.sql, transaction: (fn) => fn(inner.sql) };
    const run = async (tx: LentSql) => void (await tx.execute("SELECT ?", 1));

    assert.throws(() => gateOf(sql).lend(run), /only a transaction's gate/);
    await gateOf(sql).transaction((gate) => gate.lend(run));
    assert.deepEqual({ outer: outer.ran, inner: inner.ran }, { outer: [], inner: [["SELECT ?", [1]]] });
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

  it("a write of a value wider than the column a fixed read returns it from runs nothing: a million-character meta value, a ref name past 4,096, an id list with a longer id, an object whose id is not 40 characters", async () => {
    const h = host([]);
    const gate = gateOf(h.sql);

    const outcomes = [
      await kind(gate.write("setMeta", "k", "x".repeat(1_000_000))),
      await kind(gate.write("setRef", "r".repeat(4097), "a".repeat(40))),
      await kind(gate.write("quarantineIds", ["a".repeat(40), "b".repeat(41)])),
      await kind(gate.write("putObjects", [["a".repeat(41), "blob", 1, new Uint8Array(1)]])),
    ];

    assert.deepEqual({ outcomes, ran: h.ran }, { outcomes: ["RangeError", "RangeError", "RangeError", "RangeError"], ran: [] });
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
