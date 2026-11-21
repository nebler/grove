// The store's link to the Rust format layer's Node addon (`src/format/addon.ts`, `ingest.ts`,
// `requests.ts`): failing at once when the addon cannot load, how Rust errors and store limits
// cross, meter accounting on refused reads and requests, reader closing, event-loop yielding,
// and advertisements.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { InputError, LimitError } from "../src/errors.js";
import { addon, hashObject, translated, withHandle } from "../src/format/addon.js";
import { coreLimits, ingestPack, rustIngestPack } from "../src/format/ingest.js";
import * as requestReaders from "../src/format/requests.js";
import { type AdvertisedRef, FLUSH, type Head, type Requests, advertisement, rustRequests } from "../src/format/requests.js";
import { Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import { blobEntry, entryHead, pack } from "./packs.js";
import { meterOf } from "./repos.js";
import { memorySql } from "./sqlite.js";

/** Starts the server with a loader hook that prevents the addon from loading. */
function failedStart(hook: string) {
  const out = spawnSync(process.execPath, ["--disable-warning=DEP0205", "--import", "tsx", "--import", `./test/${hook}.ts`, "../rivet/src/server.ts"], {
    cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 10_000,
  });

  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

test("a handle closes once and the operation's error takes precedence over a close error", async () => {
  const operationError = new Error("operation failed");
  const closeError = new Error("close failed");
  let closes = 0;

  const close = () => {
    closes++;
    throw closeError;
  };

  await assert.rejects(withHandle(close, async () => { throw operationError; }), (error) => error === operationError);
  await assert.rejects(withHandle(close, () => "done"), (error) => error === closeError);
  assert.equal(closes, 2);
});

describe("loading the Node addon at start", () => {
  test("loads cleanly when the addon is built", () => {
    const script = 'const a = await import("./src/format/addon.ts"); const i = await import("./src/index.ts"); console.log(JSON.stringify({ ok: typeof a.addon.hashObject === "function" && typeof i.validRefName === "function" }))';
    const out = spawnSync(process.execPath, ["--disable-warning=DEP0205", "--import", "tsx", "--input-type=module", "-e", script], { cwd: new URL("..", import.meta.url), encoding: "utf8" });

    assert.deepEqual([out.status, out.stdout, out.stderr], [0, '{"ok":true}\n', ""]);
  });

  test("fails at once with one line naming scripts/build-addon.sh when the addon is missing or broken", () => {
    const expected = { status: 1, stdout: "", stderr: "the Node addon did not load: build it with scripts/build-addon.sh\n" };

    assert.deepEqual([failedStart("addon-missing"), failedStart("addon-refused")], [expected, expected]);
  });
});

/** An Error as the addon throws one. */
const fromAddon = (code: string, blame: "input" | "limit" | "host") => Object.assign(new Error(`message of ${code}`), { code, blame, isLimit: blame === "limit" });

describe("a Rust error in the store", () => {
  test("is a LimitError over a limit and an InputError for input refused, with the Rust's message and code", () => {
    const limit = translated(fromAddon("pack.too_many_objects", "limit"));
    const input = translated(fromAddon("pack.bad_checksum", "input"));

    assert.ok(limit instanceof LimitError && input instanceof InputError);
    assert.deepEqual([limit.message, input.message], ["message of pack.too_many_objects", "message of pack.bad_checksum"]);
    assert.deepEqual(["code" in limit && limit.code, "code" in input && input.code], ["pack.too_many_objects", "pack.bad_checksum"]);
  });

  test("is neither when the core says it is the host's, whatever its code: memory, a panic, a reader thrown away, a broken invariant, a failed deflate, a cause that is the host's, a value the addon can't take", () => {
    for (const code of ["pack.out_of_memory", "ingest.out_of_memory", "fsck.out_of_memory", "napi.panic", "napi.poisoned", "napi.out_of_memory", "pack.invariant", "ingest.deflate", "pack.zlib", "napi.bad_number"]) {
      const error = translated(fromAddon(code, "host"));

      assert.ok(!(error instanceof LimitError) && !(error instanceof InputError), code);
    }
  });

  test("through the addon says whose fault it is: a pack that is not one is the input's, a reader closed the host's", () => {
    const limits = { maxPackBytes: 1 << 20, maxObjectBytes: 1 << 20, maxObjects: 10, maxTotalBytes: 1 << 20, maxBaseBytes: 1 << 20 };

    const blameOf = (call: () => void): string => {
      try {
        call();

        return "nothing thrown";
      } catch (e) {
        return e instanceof Error && "blame" in e ? String(e.blame) : String(e);
      }
    };

    const notAPack = Buffer.from("not a pack at all, not at all, not");
    const refused = new addon.PackIngest(limits, notAPack);
    const closed = new addon.PackIngest(limits, Buffer.alloc(0));

    closed.close();
    assert.deepEqual([blameOf(() => void refused.step(notAPack, 1)), blameOf(() => void closed.step(Buffer.alloc(0), 1)), blameOf(() => void new addon.PackIngest({ ...limits, maxObjects: 0.5 }, Buffer.alloc(0)))], ["input", "host", "host"]);
  });
});

describe("napi's own errors, for an argument of the wrong type", () => {
  test("have no blame and are thrown as they are, never as the pusher's input: a wrong typed array, a missing field, a number as the kind", () => {
    const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
    const { maxObjects: _, ...missing } = limits;

    // Each passes what the types forbid, the way untyped JavaScript could: Reflect's argument
    // list is untyped, and JSON.parse gives a number where a kind belongs.
    const calls: (() => void)[] = [
      () => void Reflect.construct(addon.PackIngest, [limits, new Uint16Array(4)]),
      () => void Reflect.construct(addon.PackIngest, [missing, new Uint8Array()]),
      () => void addon.hashObject(JSON.parse("5"), new Uint8Array()),
    ];

    const seen = calls.map((call) => {
      try {
        call();

        return "nothing thrown";
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        const kept = translated(error);

        return { code: "code" in error ? error.code : undefined, blame: "blame" in error, kept: kept === error };
      }
    });

    assert.deepEqual(seen, [
      { code: "InvalidArg", blame: false, kept: true },
      { code: "InvalidArg", blame: false, kept: true },
      { code: "StringExpected", blame: false, kept: true },
    ]);
  });
});

describe("the core's limits for a push", () => {
  test("are the per-file limit and count as given, what the meter has left, and 128 MiB of bases", () => {
    const meter = meterOf({ bytes: 1 << 30 });

    meter.charge("bytes", 100);

    assert.deepEqual(coreLimits({ maxObjectBytes: 32 << 20, maxObjects: 50_000 }, meter), {
      maxPackBytes: Number.MAX_SAFE_INTEGER,
      maxObjectBytes: 32 << 20,
      maxObjects: 50_000,
      maxTotalBytes: (1 << 30) - 100,
      maxBaseBytes: 128 << 20,
    });
  });

  test("of no limit (Infinity) are the most a JavaScript number counts, and every count a pack's header holds", () => {
    assert.deepEqual(coreLimits({ maxObjectBytes: Infinity, maxObjects: Infinity }, meterOf()), {
      maxPackBytes: Number.MAX_SAFE_INTEGER,
      maxObjectBytes: Number.MAX_SAFE_INTEGER,
      maxObjects: 2 ** 32 - 1,
      maxTotalBytes: Number.MAX_SAFE_INTEGER,
      maxBaseBytes: 128 << 20,
    });
  });
});

describe("a store's limits past what the core takes", () => {
  const huge = { maxObjectBytes: 2 ** 60, maxObjects: 2 ** 40 };

  test("are clamped to the largest it takes: 2^53 - 1 bytes and 2^32 - 1 objects", () => {
    assert.deepEqual(coreLimits(huge, meterOf({ bytes: 2 ** 60 })), {
      maxPackBytes: Number.MAX_SAFE_INTEGER,
      maxObjectBytes: Number.MAX_SAFE_INTEGER,
      maxObjects: 2 ** 32 - 1,
      maxTotalBytes: Number.MAX_SAFE_INTEGER,
      maxBaseBytes: 128 << 20,
    });
  });

  test("read a pack through the addon as Infinity does", async () => {
    const stored: string[] = [];
    const n = await ingestPack(pack([blobEntry(Buffer.from("x\n"))]), async () => null, async (o) => void stored.push(o.oid), huge, meterOf());

    assert.deepEqual({ n, stored }, { n: 1, stored: [hashObject("blob", Buffer.from("x\n"))] });
  });
});

describe("a store's limit that is a fraction", () => {
  const limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
  const twoBytes = pack([blobEntry(Buffer.from("x\n"))]);

  const pushed = async (over: Partial<typeof limits>, meter = meterOf()) => {
    const repo = new Repository(memorySql(), { limits: { ...limits, ...over } });

    await repo.init({ defaultBranch: "main" });

    return (await repo.receive(twoBytes, [], meter)).unpack;
  };

  test("is taken as the whole number below it: a per-file limit of 2.5, a count of 1.5 and a meter with 100.5 left take a two-byte blob", async () => {
    const unpacked = [await pushed({ maxFileBytes: 2.5 }), await pushed({ maxObjects: 1.5 }), await pushed({}, meterOf({ bytes: 100.5 }))];

    assert.deepEqual(unpacked, ["ok", "ok", "ok"]);
  });

  test("refuses what the whole number below it refuses: a per-file limit of 1.5 and a count of 0.5", async () => {
    const unpacked = [await pushed({ maxFileBytes: 1.5 }), await pushed({ maxObjects: 0.5 })];

    assert.deepEqual(unpacked.map((u) => /over the limit of/.test(u)), [true, true]);
  });
});

describe("a read through the addon that runs out of the meter", () => {
  test("is a LimitError in the meter's words that keeps the core's code, pack.total_too_large", async () => {
    const read = ingestPack(pack([blobEntry(Buffer.alloc(100))]), async () => null, async () => {}, { maxObjectBytes: 1 << 20, maxObjects: 10 }, meterOf({ bytes: 50 }));

    await assert.rejects(read, (e) => {
      assert.ok(e instanceof LimitError);
      assert.deepEqual({ message: e.message, code: "code" in e ? e.code : undefined }, { message: "the request inflates to over 0.0000476837158203125 MiB", code: "pack.total_too_large" });

      return true;
    });
  });
});

describe("what a read through the addon charged, when it cannot be read", () => {
  // The real reader, but for `charged`, which throws as the host's failure would.
  const failing = (host: Error) => {
    const Base = addon.PackIngest;

    return {
      PackIngest: class extends Base {
        override charged(): number {
          throw host;
        }
      },
    };
  };

  test("fails the push with the host's error when the call returned, before anything is stored, the meter untouched", async () => {
    const host = Object.assign(new Error("charged could not be read"), { code: "napi.bad_number", blame: "host" });
    const stored: string[] = [];
    const meter = meterOf({ bytes: 100 });
    const read = rustIngestPack(failing(host))(pack([blobEntry(Buffer.from("x\n"))]), async () => null, async (o) => void stored.push(o.oid), { maxObjectBytes: 1 << 20, maxObjects: 10 }, meter);

    await assert.rejects(read, host);
    assert.deepEqual({ stored, left: meter.left("bytes") }, { stored: [], left: 100 });
  });

  test("keeps the call's own error when the call failed too: a refused pack is refused as the input's", async () => {
    const host = Object.assign(new Error("charged could not be read"), { code: "napi.bad_number", blame: "host" });
    const malformed = pack([blobEntry(Buffer.from("x\n")), [entryHead(5, 1), deflateSync("y")]]);
    const read = rustIngestPack(failing(host))(malformed, async () => null, async () => {}, { maxObjectBytes: 1 << 20, maxObjects: 10 }, meterOf({ bytes: 100 }));

    await assert.rejects(read, (e) => e instanceof InputError && /bad pack entry type 5/.test(e.message));
  });
});

describe("a refused read", () => {
  test("charges the meter what it read before it refused: a two-byte blob, then an entry of type 5, leave 98 of 100", async () => {
    const malformed = pack([blobEntry(Buffer.from("x\n")), [entryHead(5, 1), deflateSync("y")]]);
    const meter = meterOf({ bytes: 100 });

    await assert.rejects(ingestPack(malformed, async () => null, async () => {}, { maxObjectBytes: 1 << 20, maxObjects: 10 }, meter), /bad pack entry type 5/);
    assert.equal(meter.left("bytes"), 98);
  });
});

describe("a refused request", () => {
  const pkt = (s: string) => Buffer.concat([Buffer.from((Buffer.byteLength(s) + 4).toString(16).padStart(4, "0")), Buffer.from(s)]);
  const A = "a".repeat(40);
  const meter = (items: number, bytes: number) => new Meter({ items, bytes, reach: 0 });
  const left = (m: Meter) => ({ items: m.left("items"), bytes: m.left("bytes") });

  // Each request, how it is read, the meter it is read within, and what that meter has left after
  // the refusal: every line read before it charged, a line refused for a bound or its length not.
  const cases: { what: string; read: (r: Requests, m: Meter) => void; items: number; bytes: number; left: { items: number; bytes: number } }[] = [
    // "bogus\n", 10 bytes, and the flush.
    { what: "a push of a line that is no command", read: (r, m) => void r.readPush(Buffer.concat([pkt("bogus\n"), FLUSH]), m, 1 << 20), items: 100, bytes: 1000, left: { items: 98, bytes: 986 } },
    // command=ls-refs (20 bytes) and peel (9) fit two items; the flush is the third.
    { what: "a v2 request past an allowance of two lines", read: (r, m) => void r.readFetchV2(Buffer.concat([pkt("command=ls-refs\n"), pkt("peel\n"), FLUSH]), m), items: 2, bytes: 1000, left: { items: 0, bytes: 971 } },
    // The same within 25 bytes: the 9 bytes of peel do not fit after the 20.
    { what: "a v2 request past an allowance of 25 bytes", read: (r, m) => void r.readFetchV2(Buffer.concat([pkt("command=ls-refs\n"), pkt("peel\n"), FLUSH]), m), items: 100, bytes: 25, left: { items: 99, bytes: 5 } },
    // Two commands of 108 bytes within ref updates of 150 bytes: the second is not charged.
    { what: "a push past its ref updates' bytes", read: (r, m) => void r.readPush(Buffer.concat([pkt(`${A} ${A} refs/heads/abcdefghij\n`), pkt(`${A} ${A} refs/heads/abcdefghij\n`), FLUSH]), m, 150), items: 100, bytes: 1000, left: { items: 99, bytes: 892 } },
    // A line that says 9 bytes and has 2: charged as it said, then refused.
    { what: "a v2 request whose last line is cut short", read: (r, m) => void r.readFetchV2(Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0009ab")]), m), items: 100, bytes: 1000, left: { items: 98, bytes: 971 } },
    // A length that is not one is charged nothing.
    { what: "a v2 request whose second length is not hex", read: (r, m) => void r.readFetchV2(Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("00zz")]), m), items: 100, bytes: 1000, left: { items: 99, bytes: 980 } },
    // A want (50 bytes) and its flush, a have (50), then a negotiation line cut short: the wants' charges and its.
    { what: "a v0 fetch whose negotiation is cut short", read: (r, m) => void r.readFetchV1(Buffer.concat([pkt(`want ${A}\n`), FLUSH, pkt(`have ${A}\n`), Buffer.from("0009ab")]), m), items: 100, bytes: 1000, left: { items: 96, bytes: 887 } },
  ];

  for (const c of cases) {
    test(`charges what was read before the refusal: ${c.what}`, () => {
      const m = meter(c.items, c.bytes);

      assert.throws(() => c.read(requestReaders, m));
      assert.deepEqual(left(m), c.left);
    });
  }

  test("is charged what the core counted when making its result throws, as a completed read is: a setter on Object.prototype that throws", () => {
    const readers = rustRequests(addon);
    const push = Buffer.concat([pkt(`${"0".repeat(40)} ${A} refs/heads/x\n`), FLUSH]);
    const fetch = Buffer.concat([pkt("command=fetch\n"), Buffer.from("0001"), pkt(`want ${A}\n`), pkt("done\n"), FLUSH]);
    const v1 = Buffer.concat([pkt(`want ${A}\n`), FLUSH, pkt("done\n")]);

    // Code in the server's process: a setter for a key the addon gives its result.
    const throwing = (key: string, read: (m: Meter) => void) => {
      const m = meter(100, 1000);

      Object.defineProperty(Object.prototype, key, { set: () => { throw new Error(`a setter for ${key}`); }, configurable: true });

      try {
        assert.throws(() => read(m), new RegExp(`a setter for ${key}`));
      } finally {
        Reflect.deleteProperty(Object.prototype, key);
      }

      return left(m);
    };

    const completed = (read: (m: Meter) => void) => {
      const m = meter(100, 1000);

      read(m);

      return left(m);
    };

    const reads: [string, (m: Meter) => void][] = [
      ["commands", (m) => void readers.readPush(push, m, 1 << 20)],
      ["wants", (m) => void readers.readFetchV2(fetch, m)],
      ["negotiation", (m) => void readers.readFetchV1(v1, m)],
    ];

    // The push's command, 99 bytes, and its flush; the fetch's 18, 4, 50, 9 and 4; the v0 fetch's 50, 4 and 9.
    assert.deepEqual(
      reads.map(([key, read]) => ({ thrown: throwing(key, read), completed: completed(read) })),
      [
        { thrown: { items: 98, bytes: 897 }, completed: { items: 98, bytes: 897 } },
        { thrown: { items: 95, bytes: 915 }, completed: { items: 95, bytes: 915 } },
        { thrown: { items: 97, bytes: 937 }, completed: { items: 97, bytes: 937 } },
      ],
    );
  });
});

describe("ingestPack", () => {
  const blob = Buffer.from("x\n");
  const limits = { maxObjectBytes: 1 << 20, maxObjects: 10 };

  test("closes its reader on every path: read, refused, and the store's lookup or sink throwing", async () => {
    const made: InstanceType<typeof addon.PackIngest>[] = [];
    const Base = addon.PackIngest;

    const counting = {
      PackIngest: class extends Base {
        constructor(...args: ConstructorParameters<typeof Base>) {
          super(...args);
          made.push(this);
        }
      },
    };

    const base = Buffer.from("hello");
    const delta = Buffer.from([5, 12, 0x90, 5, 7, ...Buffer.from(", world")]);
    const thin = pack([blobEntry(blob), [entryHead(7, delta.length), Buffer.from(hashObject("blob", base), "hex"), deflateSync(delta)]]);
    const found = async () => ({ type: "blob" as const, data: base });
    const failed = new Error("the store failed");
    const read = rustIngestPack(counting);
    const outcomes: string[] = [];

    for (const [lookup, sink] of [[found, async () => {}], [async () => null, async () => {}], [async () => { throw failed; }, async () => {}], [found, async () => { throw failed; }]] as const) {
      try {
        outcomes.push(String(await read(thin, lookup, sink, limits, meterOf())));
      } catch (e) {
        outcomes.push(e === failed ? "the store failed" : e instanceof InputError ? "refused" : String(e));
      }
    }

    const closed = made.map((reader) => {
      try {
        reader.noBase();

        return "open";
      } catch (e) {
        return e instanceof Error && "code" in e ? String(e.code) : String(e);
      }
    });

    assert.deepEqual({ outcomes, closed }, { outcomes: ["2", "refused", "the store failed", "the store failed"], closed: Array(4).fill("napi.closed") });
  });

  test("a thin pack looks up its base once and charges 26 bytes apart from the lookup", async () => {
    const base = Buffer.from("hello");
    const baseId = "b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0";
    const delta = Buffer.from([5, 12, 0x90, 5, 7, ...Buffer.from(", world")]);
    const thin = pack([blobEntry(blob), [entryHead(7, delta.length), Buffer.from(baseId, "hex"), deflateSync(delta)]]);
    const meter = meterOf({ bytes: 1 << 20 });
    const reads: string[] = [];
    const objects: string[] = [];

    const count = await ingestPack(thin, async (id) => {
      reads.push(id);

      return { type: "blob", data: base };
    }, async (o) => void objects.push(o.oid), limits, meter);

    // The store charges the base when it reads it. Ingest must leave that charge to the lookup.
    assert.deepEqual({ count, reads, objects, left: meter.left("bytes") }, {
      count: 2,
      reads: [baseId],
      objects: ["587be6b4c3f93f93c489c0111bba5596147a26cb", "8c01d89ae06311834ee4b1fab2f0414d35f01102"],
      left: 1_048_550,
    });
  });

  test("yields to the event loop after the first pass and after each step", async () => {
    // Three blobs of 6 MiB of zeros, a small pack: each costs a step of 8 MiB on its own.
    const zeros = Buffer.alloc(6 << 20);
    const three = pack([blobEntry(zeros), blobEntry(Buffer.concat([zeros, Buffer.from("1")])), blobEntry(Buffer.concat([zeros, Buffer.from("2")]))]);
    let turns = 0;
    let reading = true;

    const tick = () => {
      turns++;

      if (reading) setImmediate(tick);
    };

    setImmediate(tick);

    const n = await ingestPack(three, async () => null, async () => {}, { maxObjectBytes: 8 << 20, maxObjects: 10 }, meterOf());

    reading = false;
    assert.deepEqual({ n, turns }, { n: 3, turns: 4 });
  });
});

describe("the advertisement", () => {
  const [a, b] = ["a", "b"].map((x) => x.repeat(40));
  const head: Head = { target: "refs/heads/main", id: a ?? null };
  const tags: AdvertisedRef[] = [{ name: "refs/heads/main", id: a ?? "", peeled: null }, { name: "refs/tags/v1", id: b ?? "", peeled: a ?? null }];

  test("for a fetch of peeled tags, is written out", () => {
    assert.equal(
      advertisement("git-upload-pack", tags, head, false).toString("latin1"),
      `001e# service=git-upload-pack\n0000` +
        `0082${a} HEAD\0side-band-64k ofs-delta no-progress symref=HEAD:refs/heads/main agent=grove/0.1\n` +
        `003d${a} refs/heads/main\n003a${b} refs/tags/v1\n003d${a} refs/tags/v1^{}\n0000`,
    );
  });
});
