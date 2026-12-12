import assert from "node:assert/strict";
import { gateOf } from "../src/sql.js";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Db } from "../src/db.js";
import { unmetered } from "../src/meter.js";
import { PackWriter } from "../src/packs.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { memorySql } from "./sqlite.js";

describe("a push's body between the socket and the stream", () => {
  it("keeps a pack's bytes in a buffer of its own, however small the pieces it is handed", async () => {
    const sql = memorySql();

    await new Repository(sql).init({ defaultBranch: "main" });

    const writer = new PackWriter(new Db(gateOf(sql), unmetered()));
    const pieces = Array.from({ length: 100_000 }, () => Uint8Array.of(1));

    for (const piece of pieces) await writer.append(piece);

    for (const piece of pieces) piece.fill(2);

    const id = await writer.end();
    const [stored] = await sql.execute<{ hex: string }>("SELECT group_concat(hex(z), '') AS hex FROM (SELECT z FROM pack_chunks WHERE pack = ? ORDER BY seq)", id ?? 0);

    assert.deepEqual(Buffer.from(stored?.hex ?? "", "hex"), Buffer.alloc(100_000, 1));
  });

  it("answers read-backs from the 14 MiB of blocks it holds, the newest written or read, and fetches older blocks' rows once, 4 to a query", async () => {
    const sql = memorySql();

    await new Repository(sql).init({ defaultBranch: "main" });

    let queries = 0;

    const counted: Sql = {
      execute: (q, ...p) => {
        if (/^SELECT .*pack_chunks/s.test(q)) queries++;

        return sql.execute(q, ...p);
      },
      transaction: (fn) => sql.transaction(fn),
    };

    const writer = new PackWriter(new Db(gateOf(counted), unmetered()));
    const written = randomBytes(33 << 20);

    for (let at = 0; at < written.length; at += 65536) await writer.append(written.subarray(at, at + 65536));

    const reads = [[(33 << 20) - (3 << 20), 3 << 20], [(20 << 20) + 5, 1000], [100, 1 << 20], [200, 300 << 10], [(1 << 20) - 7, 7]];
    const seen: [boolean, number][] = [];

    for (const [at = 0, len = 0] of reads) seen.push([(await writer.read(at, len)).equals(written.subarray(at, at + len)), queries]);

    assert.deepEqual(seen, [[true, 0], [true, 0], [true, 2], [true, 2], [true, 2]]);
  });
});
