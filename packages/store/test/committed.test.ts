import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Repository } from "../src/repository.js";
import { STATEMENTS } from "../src/statements.js";
import type { Sql } from "../src/sql.js";
import { newRepo } from "./repos.js";
import { memorySql, spied } from "./sqlite.js";

const oidOf = async (repo: Repository, dir: string, name: string) => (await repo.list("main", dir)).find((e) => e.name === name)?.oid ?? "";

async function based(changes: Record<string, string>) {
  const sql = memorySql();
  const repo = await newRepo(sql);
  const base = await repo.commit({ changes, message: "base" });

  return { sql, repo, base };
}

function idsIn(json: string): string[] {
  const ids: unknown = JSON.parse(json);

  assert(Array.isArray(ids));

  return ids.map(String).toSorted();
}

const refusal = (sql: Sql, changes: Record<string, string>) => new Repository(sql).commit({ changes, message: "on a broken graph" }).then(() => "landed", (e: Error) => e.message);

describe("a commit's check", () => {
  it("reads back none of the objects the commit wrote: it looks up its parent and the entries it inherits, in one statement", async () => {
    const { sql, repo, base } = await based({ a: "1", "d/x": "2" });
    const lookedUp: string[][] = [];
    let written = false;

    const watched = spied(sql, (q) => void (written ||= q.startsWith("INSERT OR IGNORE INTO objects")));

    const ids = (s: Sql): Sql => ({
      execute: (q, ...p) => {
        const listed = p.map(String).find((v) => v.startsWith('["'));

        if (written && q.startsWith("SELECT") && listed !== undefined) lookedUp.push(idsIn(listed));

        return s.execute(q, ...p);
      },
      transaction: (fn) => s.transaction((tx) => fn(ids(tx))),
    });

    await new Repository(ids(watched)).commit({ changes: { "d/y": "3" }, message: "one more" });

    assert.deepEqual(lookedUp, [[base.commit, await oidOf(repo, "", "a"), await oidOf(repo, "d", "x")].toSorted()]);
  });

  it("refuses a commit over an inherited blob missing from the store, and nothing lands", async () => {
    const { sql, repo, base } = await based({ a: "1", "d/x": "2" });

    await sql.execute("DELETE FROM objects WHERE oid = ?", await oidOf(repo, "", "a"));

    assert.deepEqual([await refusal(sql, { "d/y": "3" }), await repo.resolve("main")], [`commit refused: missing blob ${await oidOf(repo, "", "a")}`, base.commit]);
  });

  it("refuses a commit over an inherited tree missing from the store", async () => {
    const { sql, repo, base } = await based({ "a/b/x": "1", c: "2" });
    const a = await oidOf(repo, "", "a");

    await sql.execute("DELETE FROM objects WHERE oid = ?", a);

    assert.deepEqual([await refusal(sql, { c: "3" }), await repo.resolve("main")], [`commit refused: missing tree ${a}`, base.commit]);
  });

  it("refuses a commit over an inherited entry whose stored object is of another type", async () => {
    const { sql, repo, base } = await based({ a: "1", c: "2" });

    const a = await oidOf(repo, "", "a");

    await sql.execute("UPDATE objects SET type = 'tree' WHERE oid = ?", a);

    assert.deepEqual([await refusal(sql, { c: "3" }), await repo.resolve("main")], [`commit refused: ${a} is a tree, not a blob`, base.commit]);
  });

  it("walks into an inherited tree still in quarantine, and refuses the commit when what it holds is missing", async () => {
    const { sql, repo, base } = await based({ "a/x": "1", c: "2" });

    await sql.execute("INSERT INTO quarantine (oid) VALUES (?)", await oidOf(repo, "", "a"));
    await sql.execute("DELETE FROM objects WHERE oid = ?", await oidOf(repo, "a", "x"));

    assert.deepEqual([await refusal(sql, { c: "3" }), await repo.resolve("main")], [`commit refused: missing blob ${await oidOf(repo, "a", "x")}`, base.commit]);
  });

  it("trusts an inherited tree out of quarantine without reading what it holds", async () => {
    const { sql, repo } = await based({ "a/x": "1", c: "2" });

    await sql.execute("DELETE FROM objects WHERE oid = ?", await oidOf(repo, "a", "x"));

    assert.equal(await refusal(sql, { c: "3" }), "landed");
  });

  it("finds an object's type in the objects_type index alone, and seeks its row only when it is in quarantine", async () => {
    const sql = memorySql();

    await newRepo(sql);

    const nulls = Array<null>(5).fill(null);
    const plan = await sql.execute<{ detail: string }>(`EXPLAIN QUERY PLAN ${STATEMENTS.checkCandidates.text}`, ...nulls);
    const opcodes = await sql.execute<{ opcode: string }>(`EXPLAIN ${STATEMENTS.checkCandidates.text}`, ...nulls);

    const indexes = plan.flatMap((r) => /USING (?:COVERING )?INDEX (\w+)/.exec(r.detail)?.slice(1) ?? []);

    assert.deepEqual([indexes, opcodes.some((r) => r.opcode === "DeferredSeek")], [["objects_type", "sqlite_autoindex_quarantine_1", "objects_type", "located_oid", "sqlite_autoindex_quarantine_1"], true]);
  });

  it("a commit of one file one directory down runs eleven statements: one for the settings, one for the branch, three to read its tip and trees, two to store, one to check, three to publish and move", async () => {
    const { sql } = await based({ a: "1", "d/x": "2" });
    const flat = (text: string) => text.replace(/\s+/g, " ");
    const runs = (q: string, text: string) => (text.includes("{values}") ? flat(q).startsWith(flat(text.split("{values}")[0] ?? "")) : flat(q) === flat(text));
    const nameOf = (q: string) => Object.entries(STATEMENTS).flatMap(([name, d]) => (runs(q, d.text) ? [name] : [])).join(" or ");
    const ran: string[] = [];

    await new Repository(spied(sql, (q) => void ran.push(nameOf(q)))).commit({ changes: { "d/y": "3" }, message: "one more" });

    assert.deepEqual(ran, ["writable", "refByName", "commitPrefix", "candidates", "candidates", "quarantineNew", "putObjects", "checkCandidates", "putParents", "forgetQuarantine or publishIds", "setRef"]);
  });
});
