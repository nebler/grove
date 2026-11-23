import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Db } from "../src/db.js";
import { Meter, unmetered } from "../src/meter.js";
import { PackWriter } from "../src/packs.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { memorySql } from "./sqlite.js";

const BLOCK = 256 << 10;

async function writerOn(meter: Meter) {
  const sql = memorySql();

  await new Repository(sql).init({ defaultBranch: "main" });

  const seen = { selects: 0 };

  const counted: Sql = {
    execute: (q, ...p) => {
      if (/^SELECT .*pack_chunks/s.test(q)) seen.selects++;

      return sql.execute(q, ...p);
    },
    transaction: (fn) => sql.transaction(fn),
  };

  return { writer: new PackWriter(new Db(counted, meter)), seen };
}

function lcg(seed: number): (below: number) => number {
  let state = seed;

  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;

    return (state >>> 8) % below;
  };
}

describe("a push's pack writer", () => {
  it("answers a read that crosses from a stored block it let go into one not yet written", async () => {
    const { writer } = await writerOn(unmetered());
    const written = randomBytes(132 * BLOCK);

    await writer.append(written);

    for (let i = 0; i < 64; i++) await writer.read(i * BLOCK, 1);

    assert.deepEqual(await writer.read(128 * BLOCK - 1, 2), written.subarray(128 * BLOCK - 1, 128 * BLOCK + 1));
  });

  it("charges the rows a read-back fetches before it selects them: no room refuses with nothing selected", async () => {
    const { writer, seen } = await writerOn(new Meter({ bytes: 0, items: 0, reach: 0 }));

    await writer.append(randomBytes(132 * BLOCK));

    const refused = await writer.read(0, 1).then(() => "read", (e: Error) => e.message);

    assert.deepEqual([refused, seen.selects], ["the request inflates to over 0 MiB", 0]);
  });

  it("fetches the neighbours of a missed block only as far as the meter has room, and charges each", async () => {
    const meter = new Meter({ bytes: 2 * BLOCK, items: 0, reach: 0 });
    const { writer, seen } = await writerOn(meter);
    const written = randomBytes(132 * BLOCK);

    await writer.append(written);

    const first = await writer.read(10, 100);
    const second = await writer.read(BLOCK + 10, 100);
    const leftAfterTwo = meter.left("bytes");
    const third = await writer.read(2 * BLOCK + 10, 100).then(() => "read", (e: Error) => e.message);

    assert.deepEqual(
      [first.equals(written.subarray(10, 110)), second.equals(written.subarray(BLOCK + 10, BLOCK + 110)), seen.selects, leftAfterTwo, third],
      [true, true, 1, 0, "the request inflates to over 0.5 MiB"],
    );
  });

  it("reads back what was appended, from any mix of blocks let go, held and not yet written, as a copy of the bytes would", async () => {
    const { writer } = await writerOn(unmetered());
    const copy = randomBytes(60 << 20);
    const next = lcg(7);
    let length = 0;
    const wrong: string[] = [];

    for (let step = 0; step < 3000; step++) {
      if (next(3) === 0 && length < copy.length) {
        const n = Math.min(copy.length - length, 1 + next(2 * BLOCK));

        await writer.append(copy.subarray(length, length + n));
        length += n;
      }

      if (length === 0) continue;

      const batches = Math.floor(length / (32 * BLOCK));
      const kind = next(4);
      const at = kind === 0 ? Math.max(0, length - 1 - next(4 * BLOCK)) : kind === 1 && batches > 0 ? (1 + next(batches)) * 32 * BLOCK - 1 - next(BLOCK) : next(length);
      const len = Math.min(length - at, 1 + next(BLOCK + 2));
      const read = await writer.read(at, len);

      if (!read.equals(copy.subarray(at, at + len))) wrong.push(`${at}+${len} of ${length}`);
    }

    assert.deepEqual(wrong, []);
  });
});
