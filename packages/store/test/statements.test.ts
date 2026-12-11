import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { type Declared, SCHEMA_STATEMENTS, STATEMENTS } from "../src/statements.js";

const declared: [string, Declared][] = Object.entries(STATEMENTS);
const reads = declared.flatMap(([name, d]) => (d.kind === "write" ? [] : [[name, d] as const]));
const writes = declared.flatMap(([name, d]) => (d.kind === "write" ? [[name, d] as const] : []));

function migrated(): DatabaseSync {
  const db = new DatabaseSync(":memory:");

  for (const name of SCHEMA_STATEMENTS) db.exec(STATEMENTS[name].text);

  db.exec(STATEMENTS.thinnedTable.text);
  db.exec(STATEMENTS.thinnedTrigger.text);

  db.exec("CREATE TRIGGER quarantine_new AFTER INSERT ON objects BEGIN SELECT 1; END");

  return db;
}

const textOf = (d: Declared) => (d.kind === "write" && d.values ? d.text.replace("{values}", d.values.tuple) : d.text);

describe("every statement the store runs is declared in statements.ts", () => {
  it("no statement's text holds a comment or a second statement", () => {
    assert.deepEqual(declared.flatMap(([name, d]) => (/--|\/\*|;/.test(textOf(d).replace(/^(CREATE TRIGGER [^;]* BEGIN [^;]*); END$/, "$1 END")) ? [name] : [])), []);
  });

  it("every read ends in the LIMIT it declares, but an insert that returns the one row it makes", () => {
    const wrong = reads.filter(([, d]) => {
      if (/^INSERT INTO \w+ \([^)]*\) VALUES \([^)]*\) RETURNING \w+$/.test(d.text)) return d.limit !== 1;

      return !d.text.endsWith(` LIMIT ${d.limit}`);
    });

    assert.deepEqual(wrong.map(([name]) => name), []);
  });

  it("every read returns the columns it declares, as SQLite reports them, and every write returns none", () => {
    const db = migrated();
    const names = (d: Declared) => (d.kind === "write" ? [] : [...Object.keys(d.columns), ...(d.kind === "charged" ? Object.keys(d.sized) : [])].sort());

    const differ = declared.filter(([, d]) => {
      const columns = db.prepare(textOf(d)).columns().map((c) => c.name).sort();

      return JSON.stringify(columns) !== JSON.stringify(names(d));
    });

    assert.deepEqual(differ.map(([name]) => name), []);
  });

  it("every write is an INSERT, UPDATE, DELETE, CREATE or DROP that returns nothing, and only a write of a VALUES list has {values}", () => {
    const wrong = writes.filter(([, d]) => !/^(INSERT|UPDATE|DELETE|CREATE|DROP) /.test(d.text) || /\bRETURNING\b/.test(d.text) || d.text.includes("{values}") !== (d.values !== undefined));

    assert.deepEqual(wrong.map(([name]) => name), []);
  });

  it("the reads that return stored bytes are these charged ones, each declaring its sized columns (a fixed or paged read has no field for one)", () => {
    const sized = reads.flatMap(([name, d]) => (d.kind === "charged" && Object.keys(d.sized).length > 0 ? [name] : [])).sort();

    assert.deepEqual(sized, [
      "candidates", "checkCandidates", "chunkSlices", "chunksBetween", "chunksBySeq", "commitPrefix", "looseBodies", "looseObject", "looseObjects", "looseToSend",
      "namedReadRef", "publishedLooseObject", "publishedTagPrefixes", "publishedTypedLooseObject", "readBackChunks", "tagPrefixes",
    ]);
  });
});
