import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { STATEMENTS } from "../../store/src/statements.js";
import { FLEET_SCHEMA, FLEET_STATISTICS } from "../src/schema.js";
import { scopedText } from "../src/scope.js";

const WRITTEN_BY_HAND = new Set(["putObjects", "restoreObjects"]);
const PAST_DATABASE = /^\s*(CREATE|DROP)\b|sqlite_master/;
const TEMPORARY = /\b(?:FROM|JOIN) (chain|walk|line|page|wanted|tip|near|copies)(?: ([a-z]))?\b/g;
const SCANNED = /^SCAN (\w+)/;
const LISTED = new Set(["j", "v", "json_each", "CONSTANT"]);

it("no statement of the store, scoped to one repository, scans a table all repositories share", () => {
  const db = new DatabaseSync(":memory:");

  for (const statement of [...FLEET_SCHEMA, ...FLEET_STATISTICS]) db.exec(statement);

  const scans = Object.entries(STATEMENTS).flatMap(([name, { text, ...declared }]) => {
    if (WRITTEN_BY_HAND.has(name) || PAST_DATABASE.test(text)) return [];

    const filled = "values" in declared && declared.values ? text.replace("{values}", declared.values.tuple) : text;

    const temporary = new Set([...text.matchAll(TEMPORARY)].flatMap((m) => [m[1], m[2]]));

    const shared = (detail: string) => {
      const table = SCANNED.exec(detail)?.[1];

      return table !== undefined && !/^\d+$/.test(table) && !LISTED.has(table) && !temporary.has(table);
    };

    return scopedText(filled).flatMap((scoped) => db.prepare(`EXPLAIN QUERY PLAN ${scoped}`).all(...Array.from({ length: Math.max(1, ...[...scoped.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]))) }, () => null))
      .map((row) => String(row.detail)).filter((detail) => shared(detail)).map((detail) => `${name}: ${detail}`));
  });

  assert.deepEqual(scans, []);
});

it("a lookup by id starts from the ids asked for, not from everything the repository holds", () => {
  const db = new DatabaseSync(":memory:");

  for (const statement of [...FLEET_SCHEMA, ...FLEET_STATISTICS]) db.exec(statement);

  for (const name of ["candidates", "checkCandidates", "toSend", "looseBodies", "looseObject", "storedAlready"] as const) {
    const plan = scopedText(STATEMENTS[name].text).flatMap((scoped) => db.prepare(`EXPLAIN QUERY PLAN ${scoped}`).all(...Array.from({ length: Math.max(...[...scoped.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]))) }, () => null)).map((row) => String(row.detail)));

    assert.deepEqual(plan.filter((detail) => /\((?:repo=\?)\)/.test(detail) && !detail.includes("fleet_quarantine")), [], name);
  }
});
