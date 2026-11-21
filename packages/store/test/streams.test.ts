// A fetch's pack stream (`Repository.send`) and a bundle's (`Repository.bundle`) free what they
// hold on every way they end: returned or thrown into, unread or after the first chunk, read to
// the end, failing as they stream, left unread past the idle limit, and a failure between the plan
// and the stream's handoff. Each frees its plan and the repository's share of its lock.
import assert from "node:assert/strict";
import { type TestContext, describe, it } from "node:test";
import { addon } from "../src/format/addon.js";
import { closeOnStreamEnd } from "../src/stream.js";
import { Repository } from "../src/repository.js";
import { type Log, silent } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { memorySql } from "./sqlite.js";

const IDLE_MS = 20;

async function filled(sql: Sql, streamIdleMs: number, log: Log = silent): Promise<{ repo: Repository; main: string }> {
  const repo = new Repository(sql, { streamIdleMs, log });

  await repo.init({ defaultBranch: "main" });

  for (let i = 0; i < 5; i++) await repo.commit({ changes: { [`f${i}`]: String(i) }, message: String(i) });

  return { repo, main: (await repo.refs()).get("refs/heads/main") ?? "" };
}

function watchPlans(t: TestContext) {
  const counts = { opened: 0, closed: 0 };
  const original = addon.SelectWalk.prototype.plan;

  t.mock.method(addon.SelectWalk.prototype, "plan", function (this: InstanceType<typeof addon.SelectWalk>, thin: boolean) {
    const plan = original.call(this, thin);
    const close = plan.close.bind(plan);

    counts.opened++;

    t.mock.method(plan, "close", () => {
      close();
      counts.closed++;
    });

    return plan;
  });

  return counts;
}

const thrown = new Error("thrown into the stream");

/** What `use` does with a stream, by how it ends. */
const uses: [string, (chunks: AsyncGenerator<Buffer>, sql: Sql) => Promise<void>][] = [
  ["returned unread", async (chunks) => void (await chunks.return(undefined))],
  [
    "returned unread and read in the same breath: the read finds it over",
    async (chunks) => {
      const [, read] = await Promise.all([chunks.return(undefined), chunks.next()]);

      assert.equal(read.done, true);
    },
  ],
  [
    "returned after its first chunk",
    async (chunks) => {
      await chunks.next();
      await chunks.return(undefined);
    },
  ],
  ["thrown into unread", (chunks) => assert.rejects(chunks.throw(thrown), thrown)],
  [
    "thrown into after its first chunk",
    async (chunks) => {
      await chunks.next();
      await assert.rejects(chunks.throw(thrown), thrown);
    },
  ],
  [
    "read to its end",
    async (chunks) => {
      for await (const c of chunks) void c;
    },
  ],
  [
    "failing as it streams",
    async (chunks, sql) => {
      await sql.execute("DELETE FROM objects WHERE type = 'blob'");

      await assert.rejects(async () => {
        for await (const c of chunks) void c;
      });
    },
  ],
];

/**
 * Whether the share is free: a gc that waits for a held
 * share would wait GC_WAIT_MS and come back deferred, far past this test's patience for it.
 */
async function freed(repo: Repository) {
  const gc = await Promise.race([repo.gc(), new Promise<{ deferred: string }>((resolve) => setTimeout(() => resolve({ deferred: "still waiting after a second" }), 1000).unref())]);

  return !("deferred" in gc);
}

describe("a pack's stream frees its plan and share however it ends", () => {
  for (const [what, use] of uses) {
    for (const kind of ["send", "bundle"] as const) {
      it(`${kind}, ${what}`, { timeout: 30_000 }, async (t) => {
        const plans = watchPlans(t);
        const sql = memorySql();
        // An idle limit no case reaches: what frees the stream is its ending.
        const { repo, main } = await filled(sql, 600_000);
        const chunks = kind === "send" ? (await repo.send([main], [], { ofs: true, thin: false })).chunks : await repo.bundle();

        await use(chunks, sql);
        assert.equal(await freed(repo), true);
        assert.deepEqual(plans, { opened: 1, closed: 1 });
      });
    }
  }

  for (const kind of ["send", "bundle"] as const) {
    it(`${kind}, left unread past the idle limit`, { timeout: 30_000 }, async (t) => {
      const plans = watchPlans(t);
      const { repo, main } = await filled(memorySql(), IDLE_MS);
      const chunks = kind === "send" ? (await repo.send([main], [], { ofs: true, thin: false })).chunks : await repo.bundle();

      assert.deepEqual(plans, { opened: 1, closed: 0 });
      await new Promise((resolve) => setTimeout(resolve, 10 * IDLE_MS));
      assert.equal(await freed(repo), true);
      await assert.rejects(chunks.next(), /was not read/);
      assert.deepEqual(plans, { opened: 1, closed: 1 });
    });
  }

  it("a bundle header failure releases the lock without making a plan", async (t) => {
    const plans = watchPlans(t);
    const { repo } = await filled(memorySql(), 600_000);
    const from = Buffer.from;

    const failing = t.mock.method(Buffer, "from", (...args: Parameters<typeof Buffer.from>) => {
      if (String(args[0]).startsWith("# v2 git bundle\n")) throw new RangeError("the bundle header is too large");

      return from(...args);
    });

    try {
      await assert.rejects(repo.bundle(), { name: "RangeError", message: "the bundle header is too large" });
    } finally {
      failing.mock.restore();
    }

    const lock = await freed(repo);
    assert.deepEqual({ plans, lock }, { plans: { opened: 0, closed: 0 }, lock: true });
  });

  it("a failure between the plan and the stream's handoff (a log that throws) frees the plan and the share", { timeout: 30_000 }, async (t) => {
    const plans = watchPlans(t);
    let failing = false;

    const throwing: Log = {
      info: () => {
        if (failing) throw new Error("the log failed");
      },
      warn: () => {},
    };

    const { repo, main } = await filled(memorySql(), 600_000, throwing);

    failing = true;

    await assert.rejects(repo.send([main], [], { ofs: true, thin: false }), /the log failed/);
    failing = false;
    assert.equal(await freed(repo), true);
    assert.deepEqual(plans, { opened: 1, closed: 1 });
  });
});

describe("closeOnStreamEnd", () => {
  async function* two(): AsyncGenerator<number> {
    yield 1;
    yield 2;
  }

  it("ended unread twice at once: neither ending is over before the one end is", async () => {
    let [ends, release] = [0, () => {}];

    const stream = closeOnStreamEnd(two, async () => {
      await new Promise<void>((resolve) => (release = resolve));
      ends += 1;
    });

    const over: string[] = [];
    const first = stream.return(undefined).then(() => over.push("first"));
    const second = stream.return(undefined).then(() => over.push("second"));
    const third = stream.throw(new Error("thrown")).then(undefined, () => over.push("third"));

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([over, ends], [[], 0], "all three wait for the end");
    release();
    await Promise.all([first, second, third]);
    assert.deepEqual([over.toSorted(), ends], [["first", "second", "third"], 1]);
  });

  it("where the stream fails and its end fails too, the stream's error stands; an end that fails alone is thrown", async () => {
    const failingEnd = () => Promise.reject(new Error("the end failed"));
    const caller = new Error("the caller's");

    async function* failing(): AsyncGenerator<number> {
      yield 1;

      throw new Error("the stream failed");
    }

    // Thrown into unread, and after a read; failing as it is read; then the end alone, on a return and at the stream's own end.
    await assert.rejects(closeOnStreamEnd(two, failingEnd).throw(caller), caller);

    const read = closeOnStreamEnd(two, failingEnd);

    await read.next();
    await assert.rejects(read.throw(caller), caller);

    const broken = closeOnStreamEnd(failing, failingEnd);

    await broken.next();
    await assert.rejects(broken.next(), /the stream failed/);
    await assert.rejects(closeOnStreamEnd(two, failingEnd).return(undefined), /the end failed/);

    const whole = closeOnStreamEnd(two, failingEnd);

    await whole.next();
    await whole.next();
    await assert.rejects(whole.next(), /the end failed/);
  });
});
