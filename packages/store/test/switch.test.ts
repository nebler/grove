// The switch between the TypeScript and the Rust format layer (src/format/switch.ts): which
// values of GROVE_FORMAT it takes, and that under `both` a difference is counted, kept and
// logged, and never thrown; how a Rust error, the store's limits and a check's problem cross; and
// a pack's reading under both.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { InputError, LimitError } from "../src/errors.js";
import { hashObject as tsHashObject } from "../src/format/objects.js";
import { type Lookup, ingestPack as tsIngestPack } from "../src/format/pack-read.js";
import { type AdvertisedRef, type Head, advertisement as tsAdvertisement } from "../src/format/request.js";
import * as switchReaders from "../src/format/switch.js";
import { type Difference, Differences, FLUSH, type Requests, type Sink, both, bothIngestPack, bothRequests, coreLimits, formatShown, ingestPack, modeOf, rustIngestPack, rustRequests, sameProblem, translated, unmatched } from "../src/format/switch.js";
import { Meter } from "../src/meter.js";
import { Repository } from "../src/repository.js";
import { blobEntry, entryHead, ofsBytes, pack } from "./packs.js";
import { meterOf } from "./repos.js";
import { memorySql } from "./sqlite.js";

const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const WRONG = "0123456789012345678901234567890123456789";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

describe("GROVE_FORMAT", () => {
  test("unset or empty chooses nothing, and it takes ts, rust and both", () => {
    assert.deepEqual([undefined, "", "ts", "rust", "both"].map(modeOf), [undefined, undefined, "ts", "rust", "both"]);
  });

  test("of any other value is an error that names the three", () => {
    assert.throws(() => modeOf("Rust"), { message: 'GROVE_FORMAT is "Rust": it must be rust (the default, where the addon is built), ts or both' });
  });

  test("the mode in force is shown on the start line with why", () => {
    const shown = [{ mode: "both", why: "chosen" } as const, { mode: "rust", why: "default" } as const, { mode: "ts", why: "fallback", cause: "the addon is not built" } as const].map(formatShown);

    assert.deepEqual(shown, ["format both", "format rust (the default)", "format ts: the addon is not built"]);
  });
});

describe("both", () => {
  test("answers with the Rust's id and counts, keeps and logs a different one without throwing", () => {
    const logged: Difference[] = [];
    const differences = new Differences((d) => logged.push(d));
    const hash = both(() => EMPTY_BLOB, () => WRONG, differences);
    const want = { call: "hashObject", kind: "blob", size: 0, ts: EMPTY_BLOB, rust: WRONG };

    assert.equal(hash("blob", new Uint8Array()), WRONG);
    assert.deepEqual({ count: differences.count, last: differences.last, logged }, { count: 1, last: [want], logged: [want] });
  });

  test("counts a Rust that throws where the TypeScript does not, and throws the Rust's error", () => {
    const differences = new Differences(() => {});
    const thrown = Object.assign(new Error("invalid object type"), { code: "object.bad_type" });
    const hash = both(() => EMPTY_BLOB, () => { throw thrown; }, differences);

    assert.throws(() => hash("blob", new Uint8Array()), thrown);
    assert.deepEqual(differences.last, [{ call: "hashObject", kind: "blob", size: 0, ts: EMPTY_BLOB, rust: "throws object.bad_type: invalid object type" }]);
  });

  test("counts nothing when the two agree, and keeps only the last 100", () => {
    const differences = new Differences(() => {});
    const agree = both(() => EMPTY_BLOB, () => EMPTY_BLOB, differences);
    const differ = both(() => EMPTY_BLOB, () => WRONG, differences);

    agree("blob", new Uint8Array());

    for (let size = 0; size < 101; size++) differ("blob", new Uint8Array(size));

    assert.deepEqual({ count: differences.count, kept: differences.last.length, first: differences.last[0]?.size }, { count: 101, kept: 100, first: 1 });
  });
});

const addonBuilt = existsSync(new URL("../../../crates/format-napi/grove-format.node", import.meta.url));
const addon = addonBuilt ? await import("grove-format-napi") : undefined;
const needsAddon = addonBuilt ? false : "the addon is not built: run scripts/build-addon.sh";

/**
 * A fresh process that loads the switch with GROVE_FORMAT at `value` (unset when undefined), the
 * addon as `addonIs` says (there; `missing`, as in a fresh clone; `broken`, there and failing to
 * load): what it says is in force, the warnings it gave, and its error if it failed. The switch is
 * loaded twice, by its own path and through the store's index, as a host loads it.
 */
function started(value: string | undefined, addonIs: "there" | "missing" | "broken") {
  const env = { ...process.env, GROVE_FORMAT: value };
  const hooks = addonIs === "there" ? [] : ["--import", addonIs === "missing" ? "./test/addon-missing.ts" : "./test/addon-refused.ts"];
  const script = 'const s = await import("./src/format/switch.ts"); const i = await import("./src/index.ts"); if (i.inForce !== s.inForce) throw new Error("two modes in one process"); console.log(JSON.stringify(s.inForce))';
  const out = spawnSync(process.execPath, ["--import", "tsx", ...hooks, "--input-type=module", "-e", script], { cwd: new URL("..", import.meta.url), env, encoding: "utf8" });
  const warnings = out.stderr.split("\n").flatMap((line) => /\[(GROVE_FORMAT_\w+)\] Warning: (.*)/.exec(line)?.slice(1, 3) ?? []);
  const failed = out.status === 0 ? undefined : (/Error: (GROVE_FORMAT[ =].*)/.exec(out.stderr)?.[1] ?? out.stderr);

  const inForce: unknown = out.status === 0 ? JSON.parse(out.stdout) : undefined;

  return { inForce, warnings, failed };
}

describe("the mode in force, as a process starts", () => {
  test("is the Rust by default where the addon is built, and nothing is said", { skip: needsAddon }, () => {
    assert.deepEqual(started(undefined, "there"), { inForce: { mode: "rust", why: "default" }, warnings: [], failed: undefined });
  });

  test("is the Rust by default for an empty GROVE_FORMAT too", { skip: needsAddon }, () => {
    assert.deepEqual(started("", "there"), { inForce: { mode: "rust", why: "default" }, warnings: [], failed: undefined });
  });

  test("falls back to the TypeScript by default where the addon is not built, unset or empty, and says so in one warning of its own, however often the switch is loaded", () => {
    const cause = "the addon is not built";
    const said = `GROVE_FORMAT is unset and ${cause}: the format layer is the TypeScript. For the Rust, build the addon with scripts/build-addon.sh`;
    const fellBack = { inForce: { mode: "ts", why: "fallback", cause }, warnings: ["GROVE_FORMAT_FALLBACK", said], failed: undefined };

    assert.deepEqual([started(undefined, "missing"), started("", "missing")], [fellBack, fellBack]);
  });

  // A deployment whose addon is there and broken must not go on as the other implementation.
  test("fails at start by default where the addon is there and does not load: no fallback", () => {
    const failed = "GROVE_FORMAT is unset and the Node addon is there but did not load: build it again with scripts/build-addon.sh, or set GROVE_FORMAT=ts";

    assert.deepEqual(started(undefined, "broken"), { inForce: undefined, warnings: [], failed });
  });

  test("under rust fails at start where the addon does not load, broken or not built", () => {
    const failed = "GROVE_FORMAT=rust needs the Node addon, which did not load: build it with scripts/build-addon.sh";

    assert.deepEqual([started("rust", "broken"), started("rust", "missing")], [{ inForce: undefined, warnings: [], failed }, { inForce: undefined, warnings: [], failed }]);
  });

  test("under ts never loads the addon", () => {
    assert.deepEqual(started("ts", "broken"), { inForce: { mode: "ts", why: "chosen" }, warnings: [], failed: undefined });
  });

  test("under both is chosen, with the addon", { skip: needsAddon }, () => {
    assert.deepEqual(started("both", "there"), { inForce: { mode: "both", why: "chosen" }, warnings: [], failed: undefined });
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

  test("through the addon says whose fault it is: a pack that is not one is the input's, a reader closed the host's", { skip: needsAddon }, () => {
    if (!addon) return;

    const limits = { maxPackBytes: 1 << 20, maxObjectBytes: 1 << 20, maxObjects: 10, maxTotalBytes: 1 << 20, maxBaseBytes: 1 << 20 };

    const blameOf = (call: () => void): string => {
      try {
        call();

        return "nothing thrown";
      } catch (e) {
        return e instanceof Error && "blame" in e ? String(e.blame) : String(e);
      }
    };

    const refused = new addon.PackIngest(limits, Buffer.from("not a pack at all, not at all, not"));
    const closed = new addon.PackIngest(limits, Buffer.alloc(0));

    closed.close();
    assert.deepEqual([blameOf(() => void refused.step(1)), blameOf(() => void closed.step(1)), blameOf(() => void new addon.PackIngest({ ...limits, maxObjects: 0.5 }, Buffer.alloc(0)))], ["input", "host", "host"]);
  });
});

describe("napi's own errors, for an argument of the wrong type", { skip: needsAddon }, () => {
  test("have no blame and are thrown as they are, never as the pusher's input: a wrong typed array, a missing field, a number as the kind", () => {
    if (!addon) return;

    const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
    const { maxObjects: _, ...missing } = limits;

    // Each passes what the types forbid, the way untyped JavaScript could: Reflect's argument
    // list is untyped, and JSON.parse gives a number where a kind belongs.
    const calls: (() => void)[] = [
      () => void Reflect.construct(addon.PackIngest, [limits, new Uint16Array(4)]),
      () => void Reflect.construct(addon.PackIngest, [missing, new Uint8Array()]),
      () => addon.checkObject(JSON.parse("5"), new Uint8Array()),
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
  test("are the per-file limit and count as given, what the meter has left, and 256 MiB of bases", () => {
    const meter = meterOf({ bytes: 1 << 30 });

    meter.charge("bytes", 100);

    assert.deepEqual(coreLimits({ maxObjectBytes: 32 << 20, maxObjects: 50_000 }, meter), {
      maxPackBytes: Number.MAX_SAFE_INTEGER,
      maxObjectBytes: 32 << 20,
      maxObjects: 50_000,
      maxTotalBytes: (1 << 30) - 100,
      maxBaseBytes: 256 << 20,
    });
  });

  test("of no limit (Infinity) are the most a JavaScript number counts, and every count a pack's header holds", () => {
    assert.deepEqual(coreLimits({ maxObjectBytes: Infinity, maxObjects: Infinity }, meterOf()), {
      maxPackBytes: Number.MAX_SAFE_INTEGER,
      maxObjectBytes: Number.MAX_SAFE_INTEGER,
      maxObjects: 2 ** 32 - 1,
      maxTotalBytes: Number.MAX_SAFE_INTEGER,
      maxBaseBytes: 256 << 20,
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
      maxBaseBytes: 256 << 20,
    });
  });

  test("read a pack through the addon as Infinity does", { skip: needsAddon }, async () => {
    if (!addon) return;

    const stored: string[] = [];
    const n = await rustIngestPack(addon)(pack([blobEntry(Buffer.from("x\n"))]), async () => null, async (o) => void stored.push(o.oid), huge, meterOf());

    assert.deepEqual({ n, stored }, { n: 1, stored: [tsHashObject("blob", Buffer.from("x\n"))] });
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

  test("is taken as the whole number below it in every mode: a per-file limit of 2.5, a count of 1.5 and a meter with 100.5 left take a two-byte blob", async () => {
    const unpacked = [await pushed({ maxFileBytes: 2.5 }), await pushed({ maxObjects: 1.5 }), await pushed({}, meterOf({ bytes: 100.5 }))];

    assert.deepEqual(unpacked, ["ok", "ok", "ok"]);
  });

  test("refuses as the TypeScript does what the whole number below it refuses: a per-file limit of 1.5 and a count of 0.5", async () => {
    const unpacked = [await pushed({ maxFileBytes: 1.5 }), await pushed({ maxObjects: 0.5 })];

    assert.deepEqual(unpacked.map((u) => /over the limit of/.test(u)), [true, true]);
  });
});

describe("a read through the addon that runs out of the meter", { skip: needsAddon }, () => {
  test("is a LimitError in the meter's words that keeps the core's code, pack.total_too_large", async () => {
    if (!addon) return;

    const read = rustIngestPack(addon)(pack([blobEntry(Buffer.alloc(100))]), async () => null, async () => {}, { maxObjectBytes: 1 << 20, maxObjects: 10 }, meterOf({ bytes: 50 }));

    await assert.rejects(read, (e) => {
      assert.ok(e instanceof LimitError);
      assert.deepEqual({ message: e.message, code: "code" in e ? e.code : undefined }, { message: "the request inflates to over 0.0000476837158203125 MiB", code: "pack.total_too_large" });

      return true;
    });
  });
});

describe("what a read through the addon charged, when it cannot be read", { skip: needsAddon }, () => {
  // The real reader, but for `charged`, which throws as the host's failure would.
  const failing = (host: Error) => {
    if (!addon) throw new Error("no addon");

    const Base = addon.PackIngest;

    return {
      ...addon,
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
  test("charges the meter what it read before it refused, in every mode: a two-byte blob, then an entry of type 5, leave 98 of 100", async () => {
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
    // The same within 30 bytes: the 9 bytes of peel do not fit after the 20.
    { what: "a v2 request past an allowance of 25 bytes", read: (r, m) => void r.readFetchV2(Buffer.concat([pkt("command=ls-refs\n"), pkt("peel\n"), FLUSH]), m), items: 100, bytes: 25, left: { items: 99, bytes: 5 } },
    // Two commands of 108 bytes within ref updates of 150 bytes: the second is not charged.
    { what: "a push past its ref updates' bytes", read: (r, m) => void r.readPush(Buffer.concat([pkt(`${A} ${A} refs/heads/abcdefghij\n`), pkt(`${A} ${A} refs/heads/abcdefghij\n`), FLUSH]), m, 150), items: 100, bytes: 1000, left: { items: 99, bytes: 892 } },
    // A line that says 9 bytes and has 2: charged as it said, then refused.
    { what: "a v2 request whose last line is cut short", read: (r, m) => void r.readFetchV2(Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("0009ab")]), m), items: 100, bytes: 1000, left: { items: 98, bytes: 971 } },
    // A length that is not one is charged nothing.
    { what: "a v2 request whose second length is not hex", read: (r, m) => void r.readFetchV2(Buffer.concat([pkt("command=ls-refs\n"), Buffer.from("00zz")]), m), items: 100, bytes: 1000, left: { items: 99, bytes: 980 } },
    // A want (50 bytes) and its flush, a have (50), then a negotiation line cut short: the wants' charges and its. (Cut short
    // as the negotiation's first line, git and the Rust take it for the input's end, and answer nothing.)
    { what: "a v0 fetch whose negotiation is cut short", read: (r, m) => void r.readFetchV1(Buffer.concat([pkt(`want ${A}\n`), FLUSH, pkt(`have ${A}\n`), Buffer.from("0009ab")]), m), items: 100, bytes: 1000, left: { items: 96, bytes: 887 } },
  ];

  for (const c of cases) {
    test(`charges what was read before the refusal, in every mode: ${c.what}`, () => {
      const m = meter(c.items, c.bytes);

      assert.throws(() => c.read(switchReaders, m));
      assert.deepEqual(left(m), c.left);
    });
  }

  test("is charged what the core counted when making its result throws, as a completed read is: a setter on Object.prototype that throws, under rust", { skip: needsAddon }, () => {
    if (!addon) return;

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

  test("is charged the same by the TypeScript and the Rust: under both, read as the switch reads it, no difference", { skip: needsAddon }, () => {
    if (!addon) return;

    const differences = new Differences(() => {});
    const readers = bothRequests(addon, differences);

    const seen = cases.map((c) => {
      const m = meter(c.items, c.bytes);

      assert.throws(() => c.read(readers, m));

      return left(m);
    });

    assert.deepEqual({ seen, differences: differences.count }, { seen: cases.map((c) => c.left), differences: 0 });
  });

  test("under both, a reading the two agree on but charge differently is a difference", { skip: needsAddon }, () => {
    if (!addon) return;

    const real = addon;
    // The Rust's reading, but saying it counted nothing.
    const uncounted = { ...real, readPush: (bound: { lines: number; bytes: number }, body: Uint8Array) => ({ ...real.readPush(bound, body), spent: { lines: 0, bytes: 0 } }) };
    const differences = new Differences(() => {});

    const push = Buffer.concat([pkt(`${"0".repeat(40)} ${A} refs/heads/a\n`), FLUSH]);

    bothRequests(uncounted, differences).readPush(push, meter(100, 1000), 1 << 20);
    assert.deepEqual(differences.last.map((d) => [d.ts, d.rust]), [[
      `none ${A} refs/heads/a as "refs/heads/a", the pack at 103, charged 2 items and 103 bytes`,
      `none ${A} refs/heads/a as "refs/heads/a", the pack at 103, charged 0 items and 0 bytes`,
    ]]);
  });
});

describe("a check's problems under both", () => {
  test("agree when both are none, or the TypeScript's text is the Rust's with the input at fault after it", () => {
    const cases: [string | null, string | null, boolean][] = [
      [null, null, true],
      ["bad mode 100645", "bad mode", true],
      ["disallowed submodule url: -x", "disallowed submodule url", true],
      ["missing author line", "missing author line", true],
      ["date out of range", null, false],
      ["bad modes", "bad mode", false],
      ["bad email", "bad name or missing email", false],
    ];

    assert.deepEqual(cases.map(([ts, rust]) => sameProblem(ts, rust)), cases.map(([, , agree]) => agree));
  });
});

describe("ingestPack under both", () => {
  const blob = Buffer.from("x\n");
  const oneBlob = pack([blobEntry(blob)]);
  const limits = { maxObjectBytes: 1 << 20, maxObjects: 10 };

  test("stores what the Rust reads, and counts another object the TypeScript does not read", async () => {
    const differences = new Differences(() => {});
    const stored: string[] = [];

    const rust = async (_: Buffer, __: Lookup, sink: Sink) => {
      await sink({ oid: WRONG, type: "blob", size: 2, z: Buffer.alloc(0) }, undefined, Buffer.alloc(0));

      return 1;
    };

    const n = await bothIngestPack(rust, differences)(oneBlob, async () => null, async (o) => void stored.push(o.oid), limits, meterOf());

    assert.deepEqual({ n, stored, count: differences.count, call: differences.last[0]?.call }, { n: 1, stored: [WRONG], count: 1, call: "ingestPack" });
  });

  const sha1 = (bytes: Uint8Array | string) => createHash("sha1").update(bytes).digest("hex");
  const x = tsHashObject("blob", blob);

  test("counts a whole object whose body is not the pack's own stream, though it inflates to the object", async () => {
    const differences = new Differences(() => {});
    const other = deflateSync(blob, { level: 1 });

    const rust = async (_: Buffer, __: Lookup, sink: Sink) => {
      await sink({ oid: x, type: "blob", size: 2, z: other }, undefined, Buffer.alloc(0), true);

      return 1;
    };

    await bothIngestPack(rust, differences)(oneBlob, async () => null, async () => {}, limits, meterOf());

    assert.deepEqual(differences.last, [{
      call: "ingestPack",
      kind: "pack",
      size: oneBlob.length,
      ts: `1 objects; ${x} came whole, its body ${sha1(deflateSync(blob))}`,
      rust: `1 objects; ${x} came whole, its body ${sha1(other)}`,
    }]);
  });

  test("counts a whole body one side handed on more often than the other, though the other handed on that body for the id once: either way round", async () => {
    // One blob whole twice, at two deflate levels: bodies a and c.
    const a = deflateSync(blob, { level: 1 });
    const c = deflateSync(blob, { level: 9 });
    const shown: [string, string][] = [];
    // The bodies in the pack, which the TypeScript hands on, and those the Rust hands on.
    const runs: [Buffer[], Buffer[]][] = [[[a, c], [a, a]], [[a, a], [a, c]]];

    for (const [inPack, fromRust] of runs) {
      const differences = new Differences(() => {});
      const p = pack(inPack.map((z) => [entryHead(3, 2), z]));

      const rust = async (_: Buffer, __: Lookup, sink: Sink) => {
        for (const z of fromRust) await sink({ oid: x, type: "blob", size: 2, z }, undefined, Buffer.alloc(0), true);

        return 2;
      };

      await bothIngestPack(rust, differences)(p, async () => null, async () => {}, limits, meterOf());
      shown.push(...differences.last.map((d): [string, string] => [d.ts, d.rust]));
    }

    const line = (z: Buffer) => `2 objects; ${x} came whole, its body ${sha1(z)}`;

    assert.deepEqual(shown, [[line(c), line(a)], [line(a), line(c)]]);
  });

  describe("of a thin pack", () => {
    const hello = Buffer.from("hello");
    const delta = Buffer.from([5, 12, 0x90, 5, 7, ...Buffer.from(", world")]);
    const helloId = tsHashObject("blob", hello);
    const world = tsHashObject("blob", Buffer.from("hello, world"));
    const thin = pack([blobEntry(blob), [entryHead(7, delta.length), Buffer.from(helloId, "hex"), deflateSync(delta)]]);

    test("counts a resolved delta whose body does not inflate to its object", async () => {
      const differences = new Differences(() => {});

      const rust = async (_: Buffer, lookup: Lookup, sink: Sink) => {
        await lookup(helloId);
        await sink({ oid: x, type: "blob", size: 2, z: deflateSync(blob) }, undefined, Buffer.alloc(0), true);
        await sink({ oid: world, type: "blob", size: 12, z: deflateSync("hello, wOrld") }, { base: helloId, size: delta.length, z: deflateSync(delta) }, Buffer.alloc(0));

        return 2;
      };

      await bothIngestPack(rust, differences)(thin, async () => ({ type: "blob", data: hello }), async () => {}, limits, meterOf());

      const line = (body: string) => `2 objects; ${world} blob 12 delta on ${helloId}, ${delta.length} bytes, ${sha1(deflateSync(delta))}, its body inflating to ${sha1(body)}, no data`;

      assert.deepEqual(differences.last, [{ call: "ingestPack", kind: "pack", size: thin.length, ts: line("hello, world"), rust: line("hello, wOrld") }]);
    });

    test("counts a resolved delta whose body has bytes after its stream, which zlib alone ignores: junk, and the stream twice", async () => {
      const good = deflateSync("hello, world");
      const seen: string[] = [];

      for (const body of [Buffer.concat([good, Buffer.from("junk")]), Buffer.concat([good, good])]) {
        const differences = new Differences(() => {});

        const rust = async (_: Buffer, lookup: Lookup, sink: Sink) => {
          await lookup(helloId);
          await sink({ oid: x, type: "blob", size: 2, z: deflateSync(blob) }, undefined, Buffer.alloc(0), true);
          await sink({ oid: world, type: "blob", size: 12, z: body }, { base: helloId, size: delta.length, z: deflateSync(delta) }, Buffer.alloc(0));

          return 2;
        };

        await bothIngestPack(rust, differences)(thin, async () => ({ type: "blob", data: hello }), async () => {}, limits, meterOf());
        seen.push(...differences.last.map((d) => d.rust));
      }

      const line = (after: number) => `2 objects; ${world} blob 12 delta on ${helloId}, ${delta.length} bytes, ${sha1(deflateSync(delta))}, its body inflating to a body with ${after} bytes after its stream, no data`;

      assert.deepEqual(seen, [line(4), line(good.length)]);
    });

    test("never calls the store's lookup for the TypeScript's reading, which a base the Rust did not ask for is none to", async () => {
      const differences = new Differences(() => {});
      const meter = meterOf({ bytes: 1 << 20 });
      let lookups = 0;

      const rust = async () => 0;

      const lookup = async () => {
        lookups++;
        meter.charge("bytes", hello.length);

        return { type: "blob" as const, data: hello };
      };

      await bothIngestPack(rust, differences)(thin, lookup, async () => {}, limits, meter);

      assert.deepEqual({ lookups, left: meter.left("bytes"), differences: differences.count }, { lookups: 0, left: 1 << 20, differences: 1 });
    });
  });

  test("counts a commit whose id and body are right but whose bytes handed on for the graph check are not, and a blob's bytes handed on at all", async () => {
    const differences = new Differences(() => {});
    const commit = Buffer.from(`tree ${EMPTY_TREE}\nauthor a <a> 0 +0000\ncommitter a <a> 0 +0000\n\nm\n`);
    const c = tsHashObject("commit", commit);
    const both = pack([[entryHead(1, commit.length), deflateSync(commit)], blobEntry(blob)]);

    const rust = async (_: Buffer, __: Lookup, sink: Sink) => {
      await sink({ oid: c, type: "commit", size: commit.length, z: deflateSync(commit) }, undefined, Buffer.from("not the commit"), true);
      await sink({ oid: x, type: "blob", size: 2, z: deflateSync(blob) }, undefined, Buffer.alloc(0), true);

      return 2;
    };

    await bothIngestPack(rust, differences)(both, async () => null, async () => {}, limits, meterOf());

    assert.deepEqual(differences.last.map((d) => [d.ts, d.rust]), [[
      `2 objects; ${c} commit ${commit.length} no delta, its body inflating to ${sha1(commit)}, its data ${sha1(commit)}`,
      `2 objects; ${c} commit ${commit.length} no delta, its body inflating to ${sha1(commit)}, its data ${sha1("not the commit")}`,
    ]]);

    const blobOnly = new Differences(() => {});

    await bothIngestPack(async (_, __, sink) => {
      await sink({ oid: x, type: "blob", size: 2, z: deflateSync(blob) }, undefined, blob, true);

      return 1;
    }, blobOnly)(oneBlob, async () => null, async () => {}, limits, meterOf());

    assert.deepEqual(blobOnly.last.map((d) => d.rust), [`1 objects; ${x} blob 2 no delta, its body inflating to ${sha1(blob)}, a blob's 2 bytes handed on`]);
  });

  test("through the addon finds no difference in a pack that holds one object twice: a blob whole at two deflate levels, and a blob whole and a delta that makes it again", { skip: needsAddon }, async () => {
    if (!addon) return;

    const twice = pack([[entryHead(3, 2), deflateSync(blob, { level: 1 })], [entryHead(3, 2), deflateSync(blob, { level: 9 })]]);
    const first = blobEntry(blob);
    // An ofs-delta on the entry before it that copies its 2 bytes: the same blob again.
    const again = [entryHead(6, 4), ofsBytes(first.reduce((n, b) => n + b.length, 0)), deflateSync(Buffer.from([2, 2, 0x90, 2]))];
    const ownBase = pack([first, again]);
    const counts: number[] = [];

    for (const p of [twice, ownBase]) {
      const differences = new Differences(() => {});
      const n = await bothIngestPack(rustIngestPack(addon), differences)(p, async () => null, async () => {}, limits, meterOf());

      counts.push(n, differences.count);
    }

    assert.deepEqual(counts, [2, 0, 2, 0]);
  });

  test("matches whole bodies by id and body, each of the TypeScript's once, whatever the order", () => {
    const rust: [string, string][] = [["a", "x"], ["b", "x"], ["a", "x"], ["a", "y"]];
    const ts: [string, string][] = [["a", "y"], ["a", "x"], ["b", "y"], ["a", "y"]];

    assert.deepEqual(unmatched(rust, ts), [["b", "x"], ["a", "x"]]);
  });

  test("matches 200,000 copies of one object in a look-up each: 150 ms on an M4 Pro, where searching the copies took about a minute", () => {
    const copies = Array.from({ length: 200_000 }, (): [string, string] => [EMPTY_BLOB, "body"]);
    const start = performance.now();

    assert.deepEqual(unmatched(copies, copies), []);
    // Searching and splicing a list of the copies for each is about 2 * 10^10 steps; a look-up
    // each is 400,000. The bound is far from both.
    assert.ok(performance.now() - start < 10_000);
  });

  test("through the addon finds no difference in 16,000 copies of the empty blob, 144 KB", { skip: needsAddon }, async () => {
    if (!addon) return;

    const differences = new Differences(() => {});
    const copies = pack(Array.from({ length: 16_000 }, () => blobEntry(Buffer.alloc(0))));
    const n = await bothIngestPack(rustIngestPack(addon), differences)(copies, async () => null, async () => {}, { maxObjectBytes: 1 << 20, maxObjects: 1 << 20 }, meterOf());

    assert.deepEqual({ n, bytes: copies.length, differences: differences.count }, { n: 16_000, bytes: 144_032, differences: 0 });
  });

  test("compares nothing when the store's sink throws, and throws what it threw", async () => {
    const differences = new Differences(() => {});
    const killed = new Error("killed");

    const rust = async (_: Buffer, __: Lookup, sink: Sink) => {
      await sink({ oid: WRONG, type: "blob", size: 2, z: Buffer.alloc(0) }, undefined, Buffer.alloc(0));

      return 1;
    };

    await assert.rejects(bothIngestPack(rust, differences)(oneBlob, async () => null, async () => { throw killed; }, limits, meterOf()), killed);
    assert.equal(differences.count, 0);
  });

  test("through the addon closes its reader on every path: read, refused, and the store's lookup or sink throwing", { skip: needsAddon }, async () => {
    if (!addon) return;

    const made: InstanceType<typeof addon.PackIngest>[] = [];
    const Base = addon.PackIngest;

    const counting = {
      ...addon,
      PackIngest: class extends Base {
        constructor(...args: ConstructorParameters<typeof Base>) {
          super(...args);
          made.push(this);
        }
      },
    };

    const base = Buffer.from("hello");
    const delta = Buffer.from([5, 12, 0x90, 5, 7, ...Buffer.from(", world")]);
    const thin = pack([blobEntry(blob), [entryHead(7, delta.length), Buffer.from(tsHashObject("blob", base), "hex"), deflateSync(delta)]]);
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

  test("through the addon yields to the event loop after the first pass and after each step", { skip: needsAddon }, async () => {
    if (!addon) return;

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

    const n = await rustIngestPack(addon)(three, async () => null, async () => {}, { maxObjectBytes: 8 << 20, maxObjects: 10 }, meterOf());

    reading = false;
    assert.deepEqual({ n, turns }, { n: 3, turns: 4 });
  });

  test("through the addon reads what the TypeScript reads and charges the meter as it does", { skip: needsAddon }, async () => {
    if (!addon) return;

    const differences = new Differences(() => {});
    const [tsMeter, rustMeter] = [meterOf({ bytes: 1 << 20 }), meterOf({ bytes: 1 << 20 })];
    const tsObjects: string[] = [];
    const rustObjects: string[] = [];
    const base = Buffer.from("hello");
    const delta = Buffer.from([5, 12, 0x90, 5, 7, ...Buffer.from(", world")]);
    const thin = pack([blobEntry(blob), [entryHead(7, delta.length), Buffer.from(tsHashObject("blob", base), "hex"), deflateSync(delta)]]);
    const lookup = async () => ({ type: "blob" as const, data: base });

    await tsIngestPack(thin, lookup, async (o) => void tsObjects.push(o.oid), limits, tsMeter);
    await bothIngestPack(rustIngestPack(addon), differences)(thin, lookup, async (o) => void rustObjects.push(o.oid), limits, rustMeter);

    assert.deepEqual({ objects: rustObjects.toSorted(), left: rustMeter.left("bytes"), differences: differences.count }, { objects: tsObjects.toSorted(), left: tsMeter.left("bytes"), differences: 0 });
  });
});

describe("the advertisement", () => {
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40));
  const head: Head = { target: "refs/heads/main", id: a ?? null };
  const unborn: Head = { target: "refs/heads/main", id: null };
  const one: AdvertisedRef[] = [{ name: "refs/heads/main", id: a ?? "", peeled: null }];
  // A tag of a commit and a tag of that tag, each peeled to the commit, and a branch after them.
  const tags: AdvertisedRef[] = [...one, { name: "refs/tags/v1", id: b ?? "", peeled: a ?? null }, { name: "refs/tags/v1-of-v1", id: c ?? "", peeled: a ?? null }, { name: "refs/heads/z", id: a ?? "", peeled: null }];
  const cases: [string, AdvertisedRef[], Head][] = [["no ref", [], unborn], ["one ref", one, head], ["peeled tags", tags, head]];

  test("of the core, packed as the switch packs it, is the TypeScript's byte for byte: a fetch's and a push's, under v0 and v2, of no ref, one and peeled tags", { skip: needsAddon }, () => {
    if (!addon) return;

    const packed = (refs: AdvertisedRef[], h: Head) => [Buffer.from(`${h.id ?? "0".repeat(40)}${h.target}`), Buffer.from(refs.map((r) => `${r.id}${r.peeled ?? "0".repeat(40)}${r.name}\0`).join(""))] as const;
    const seen: string[] = [];

    for (const service of ["git-upload-pack", "git-receive-pack"] as const) {
      for (const v2 of [false, true]) {
        for (const [what, refs, h] of cases) {
          const [packedHead, packedRefs] = packed(refs, h);
          const rust = Buffer.from(addon.advertisement(service, v2, packedHead, packedRefs));

          if (!rust.equals(tsAdvertisement(service, refs, h, v2))) seen.push(`${service}, v2 ${v2}, ${what}`);
        }
      }
    }

    assert.deepEqual(seen, []);
  });

  test("of the TypeScript, for a fetch of peeled tags, is written out", () => {
    assert.equal(
      tsAdvertisement("git-upload-pack", tags.slice(0, 2), head, false).toString("latin1"),
      `001e# service=git-upload-pack\n0000` +
        `0082${a} HEAD\0side-band-64k ofs-delta no-progress symref=HEAD:refs/heads/main agent=grove/0.1\n` +
        `003d${a} refs/heads/main\n003a${b} refs/tags/v1\n003d${a} refs/tags/v1^{}\n0000`,
    );
  });
});
