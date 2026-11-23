import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { after, before, describe, test } from "node:test";
import type { Batch, Ingested, Kind, PackIngest as PackIngestType, PackLimits } from "../../crates/format-napi/index.js";
import { api as binding, code } from "./binding.js";
import { bigPack } from "./packs.js";
import { entryHead } from "../../packages/store/src/packs.js";

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "pack.threads",
  GIT_CONFIG_VALUE_0: "1",
};

const KINDS: Kind[] = ["blob", "tree", "commit", "tag"];

function kindOf(name: string): Kind {
  const kind = KINDS.find((k) => k === name);

  if (kind === undefined) throw new Error(`git printed a type ${name}`);

  return kind;
}

class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), "grove-binding-"));

  constructor() {
    this.git("init", "-q", "-b", "main");

    const lines = Array.from({ length: 4000 }, (_, i) => `line ${i}`);

    for (let i = 0; i < 6; i++) {
      lines[i * 500] = `edited in commit ${i}`;
      this.write("big.txt", `${lines.join("\n")}\n`);
      this.write(`f${i}.txt`, `file ${i}\n`);
      this.git("add", "-A");
      this.git("commit", "-q", "-m", `commit ${i}`);
    }

    this.git("tag", "-a", "v1", "-m", "tag");
  }

  git(...args: string[]): Buffer {
    return this.input(Buffer.alloc(0), ...args);
  }

  input(stdin: Uint8Array, ...args: string[]): Buffer {
    return execFileSync("git", args, { cwd: this.dir, env, input: stdin, maxBuffer: 1 << 28 });
  }

  write(path: string, text: string) {
    execFileSync("sh", ["-c", 'cat > "$1"', "sh", join(this.dir, path)], { input: text });
  }

  pack(revs: string[], ...flags: string[]): Buffer {
    return this.input(Buffer.from(`${revs.join("\n")}\n`), "pack-objects", "--stdout", "--revs", "-q", ...flags);
  }

  objects(): Map<string, { kind: Kind; data: Buffer }> {
    const out = this.git("cat-file", "--batch-all-objects", "--batch");
    const objects = new Map<string, { kind: Kind; data: Buffer }>();

    for (let at = 0; at < out.length; ) {
      const nl = out.indexOf(10, at);
      const [id = "", kind = "", size = ""] = out.subarray(at, nl).toString().split(" ");
      const data = out.subarray(nl + 1, nl + 1 + Number(size));

      objects.set(id, { kind: kindOf(kind), data });
      at = nl + 1 + Number(size) + 1;
    }

    return objects;
  }

  firstBaseOutside(thin: Buffer): string {
    const dir = mkdtempSync(join(tmpdir(), "grove-binding-thin-"));

    try {
      const file = join(dir, "thin.pack");

      this.input(thin, "index-pack", "--stdin", "--fix-thin", file);

      const entries = this.git("verify-pack", "-v", file)
        .toString()
        .split("\n")
        .map((line) => line.split(/\s+/))
        .filter((f) => /^[0-9a-f]{40}$/.test(f[0] ?? ""))
        .map((f) => ({ id: f[0] ?? "", offset: Number(f[4]), base: f[6] }))
        .toSorted((a, b) => a.offset - b.offset)
        .slice(0, thin.readUInt32BE(8));

      const inside = new Set(entries.map((e) => e.id));
      const first = entries.find((e) => e.base !== undefined && !inside.has(e.base))?.base;

      if (first === undefined) throw new Error("git completed no base outside the pack");

      return first;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  remove() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

interface Kept {
  id: string;
  kind: Kind;
  size: number;
  data: Buffer | null;
}

const asGit = (id: string, o: { kind: Kind; data: Buffer }): Kept => ({ id, kind: o.kind, size: o.data.length, data: o.kind === "blob" ? null : o.data });

const asRead = (o: Ingested): Kept => ({ id: o.id, kind: o.kind, size: o.size, data: o.data ? Buffer.from(o.data) : null });

const byId = <T extends { id: string }>(list: T[]) => list.toSorted((a, b) => (a.id < b.id ? -1 : 1));

interface Thrown {
  code: string;
  causeCode?: string;
  blame: string;
  isLimit: boolean;
  message: string;
}

function thrownBy(fn: () => void): Thrown | "nothing thrown" {
  try {
    fn();
  } catch (e) {
    if (!(e instanceof Error) || !("code" in e) || !("isLimit" in e) || !("blame" in e)) throw e;

    const thrown: Thrown = { code: String(e.code), blame: String(e.blame), isLimit: e.isLimit === true, message: e.message };

    if ("causeCode" in e && Object.hasOwn(e, "causeCode")) thrown.causeCode = String(e.causeCode);

    return thrown;
  }

  return "nothing thrown";
}

function answerOf(call: () => Batch | void): Batch | void | Thrown {
  let batch: Batch | void = undefined;

  const thrown = thrownBy(() => {
    batch = call();
  });

  return thrown === "nothing thrown" ? batch : thrown;
}

const SET_BY_THE_BINDING = [
  "id",
  "kind",
  "size",
  "at",
  "len",
  "baseAt",
  "baseId",
  "data",
  "more",
  "need",
  "done",
  "objects",
  "next",
  "code",
  "causeCode",
  "blame",
  "isLimit",
  ...Array.from({ length: 100 }, (_, i) => String(i)),
];

type SetOn = Batch | Batch["next"] | Ingested | Ingested[] | Error;

type SetTo = SetOn | string | number | boolean | Uint8Array;

function settingCalls<T>(names: string[], onSet: () => void, fn: () => T): T {
  try {
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        set(this: SetOn, value: SetTo) {
          onSet();
          Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true });
        },
      });
    }

    return fn();
  } finally {
    for (const name of names) Reflect.deleteProperty(Object.prototype, name);
  }
}

const name = "napi";

const MAX = binding.MAX_SIZE;
  const WIDE: PackLimits = { maxPackBytes: MAX, maxObjectBytes: MAX, maxObjects: 2 ** 32 - 1, maxTotalBytes: Number.MAX_SAFE_INTEGER, maxBaseBytes: MAX };

  function reading(pack: Uint8Array, limits = WIDE): PackIngestType {
    return new binding.PackIngest(limits, pack);
  }

  function readAll(pack: Uint8Array, outside: Map<string, { kind: Kind; data: Buffer }>, budget = 8 << 20, limits = WIDE) {
    const reader = reading(pack, limits);
    const objects: Ingested[] = [];
    const needs: string[] = [];

    for (;;) {
      const { objects: batch, next }: Batch = reader.step(pack, budget);

      objects.push(...batch);

      if ("done" in next) return { objects, needs, count: next.done, charged: reader.charged() };

      if ("need" in next) {
        needs.push(next.need);

        const base = outside.get(next.need);

        if (base) reader.giveBase(base.kind, base.data);
        else reader.noBase();
      }
    }
  }

  describe(`${name}: PackIngest`, () => {
    let repo: Repo;

    before(() => {
      repo = new Repo();
    });

    after(() => repo?.remove());

    test("reads git's whole, ofs-delta and ref-delta packs into git's objects, keeping bytes for all but blobs", () => {
      const objects = repo.objects();
      const want = byId([...objects].map(([id, o]) => asGit(id, o)));

      for (const flags of [["--window=0"], ["--delta-base-offset"], []]) {
        const read = readAll(repo.pack(["main", "v1"], ...flags), new Map());

        assert.deepEqual(byId(read.objects.map(asRead)), want, flags.join(" "));
        assert.deepEqual([read.count, read.needs], [objects.size, []]);
      }
    });

    test("locates each entry in the pack: read where it says, a whole entry inflates to git's object and a delta applied to the base it names makes it", () => {
      const objects = repo.objects();

      for (const flags of [["--delta-base-offset"], []]) {
        const pack = repo.pack(["main", "v1"], ...flags);
        const read = readAll(pack, new Map());
        const byAt = new Map(read.objects.map((o) => [o.at, o.id]));

        for (const o of read.objects) {
          const entry = Buffer.from(pack.subarray(o.at, o.at + o.len));
          const head = entryHead(entry);
          const inflated = inflateSync(entry.subarray(head.payload));
          const base = "baseAt" in o ? byAt.get(o.baseAt) : "baseId" in o ? o.baseId : undefined;
          const made = base === undefined ? inflated : binding.applyDelta(objects.get(base)?.data ?? Buffer.alloc(0), inflated, o.size);

          assert.deepEqual(Buffer.from(made), objects.get(o.id)?.data, o.id);
        }

        assert.ok(read.objects.some((o) => "baseAt" in o), `no deltas in a pack of an edited file (${flags.join(" ")})`);
      }
    });

    test("applies a delta as git does, and refuses one that copies past its base or makes more than it may, in the core's codes", () => {
      const base = Buffer.from("hello");
      const delta = Buffer.from([5, 12, 0x90, 5, 7, ...Buffer.from(", world")]);

      const refusal = (call: () => Uint8Array) => {
        try {
          return Buffer.from(call()).toString();
        } catch (e) {
          return e instanceof Error && "code" in e && "blame" in e ? `${String(e.code)} ${String(e.blame)}` : String(e);
        }
      };

      assert.deepEqual(
        [
          refusal(() => binding.applyDelta(base, delta, 12)),
          refusal(() => binding.applyDelta(base, Buffer.from([5, 12, 0x90, 6]), 12)),
          refusal(() => binding.applyDelta(base, delta, 11)),
        ],
        ["hello, world", "delta.copy_out_of_range input", "delta.too_large limit"],
      );
    });

    test("asks a thin pack's base: given, it reads git's objects; with none, it refuses naming that base", () => {
      const objects = repo.objects();
      const thin = repo.pack(["main", "^main~1"], "--thin");
      const read = readAll(thin, objects);
      const first = repo.firstBaseOutside(thin);

      assert.equal(read.needs[0], first);
      assert.ok(read.objects.some((o) => "baseId" in o && o.baseId === first));

      for (const o of read.objects) assert.deepEqual(asRead(o), asGit(o.id, objects.get(o.id) ?? { kind: "blob", data: Buffer.alloc(0) }));

      assert.deepEqual(thrownBy(() => readAll(thin, new Map())), { code: "pack.missing_base", blame: "input", isLimit: false, message: `unresolvable delta: no base ${first}` });
    });

    test("a budget of 1 gives each object a batch; no budget, one batch", () => {
      const pack = repo.pack(["main", "v1"], "--window=0");
      const reader = reading(pack);
      const sizes: number[] = [];

      for (let b = reader.step(pack, 1); !("done" in b.next); b = reader.step(pack, 1)) sizes.push(b.objects.length);

      assert.deepEqual(new Set(sizes), new Set([1]));
      assert.equal(sizes.length, repo.objects().size);
      assert.deepEqual(reading(pack).step(pack, MAX).next, { done: repo.objects().size });
    });

    test("charges what the first pass inflates: every object of a pack of whole objects", () => {
      const objects = repo.objects();
      const whole = readAll(repo.pack(["main", "v1"], "--window=0"), new Map());
      const inflated = [...objects.values()].reduce((n, o) => n + o.data.length, 0);

      assert.equal(whole.charged, inflated);
    });

    const rss = () => process.memoryUsage().rss;

    test("keeps no copy of the pack and frees what it holds when its read ends or it is closed, though JavaScript still holds it: 40 readers of a 32 MiB pack grow memory by less than 512 MiB", async () => {
      const pack = bigPack(true);
      const held: PackIngestType[] = [];
      const start = rss();

      for (let i = 0; i < 40; i++) {
        const reader = reading(pack);
        let next = reader.step(pack, 8 << 20).next;

        held.push(reader);

        while ("more" in next) next = reader.step(pack, 8 << 20).next;

        if (i % 3 === 0) {
          reader.noBase();
          assert.notEqual(thrownBy(() => reader.step(pack, 8 << 20)), "nothing thrown");
        } else if (i % 3 === 1) {
          reader.giveBase("blob", Buffer.from("hello"));

          while (!("done" in reader.step(pack, 8 << 20).next));
        } else reader.close();

        await new Promise(setImmediate);
      }

      assert.ok(rss() - start < 512 << 20, `${(rss() - start) >> 20} MiB more`);
    });

    test("close frees the reader, and every later call but charged, close too, throws the binding's closed; charged still says what the read cost", () => {
      const pack = repo.pack(["main", "v1"]);
      const reader = reading(pack);
      const closed = { code: code("closed"), blame: "host", isLimit: false, message: "this PackIngest was closed" };
      const before = reader.charged();

      reader.close();

      for (const call of [() => reader.step(pack, MAX), () => reader.noBase(), () => reader.giveBase("blob", Buffer.alloc(0)), () => reader.close()]) {
        assert.deepEqual(thrownBy(call), closed);
      }

      assert.ok(before > 0);
      assert.equal(reader.charged(), before);
    });

    test("charged still answers once its reader is thrown away for a batch it could not hand on: what it had charged when its last call returned", () => {
      const pack = repo.pack(["main", "v1"], "--window=0");
      const unbroken = reading(pack);

      unbroken.step(pack, 1);
      unbroken.step(pack, 1);

      const reader = reading(pack);
      const lost = new Error("from the setter");

      reader.step(pack, 1);

      try {
        settingCalls(["id"], () => { throw lost; }, () => reader.step(pack, 1));
      } catch (e) {
        assert.equal(e, lost);
      }

      const message = "this PackIngest panicked or lost a batch before, and was thrown away";
      const poisoned = { code: code("poisoned"), blame: "host", isLimit: false, message };

      assert.deepEqual([thrownBy(() => reader.step(pack, 1)), reader.charged()], [poisoned, unbroken.charged()]);
    });

    test("reads the limits before it takes the pack: a getter that transfers the pack's buffer leaves an empty pack", () => {
      const bytes = new Uint8Array(repo.pack(["main", "v1"]));

      const limits = {
        ...WIDE,
        get maxBaseBytes() {
          bytes.buffer.transfer(0);

          return MAX;
        },
      };

      const reader = new binding.PackIngest(limits, bytes);

      assert.equal(bytes.length, 0);
      assert.deepEqual(reader.step(bytes, MAX), { objects: [], next: { done: 0 } });
    });

    test("a setter's exception is returned unchanged, poisons its reader and leaves other readers usable", () => {
      const otherPack = repo.pack(["main", "v1"]);
      const other = reading(otherPack);
      const empty = Buffer.alloc(0);
      const reader = reading(empty);
      const own = new Error("a setter's own");
      let caughtOwn = false;

      Object.defineProperty(Object.prototype, "done", {
        configurable: true,
        set() {
          throw own;
        },
      });

      try {
        reader.step(empty, 1);
      } catch (e) {
        caughtOwn = e === own;
      } finally {
        Reflect.deleteProperty(Object.prototype, "done");
      }

      const message = "this PackIngest panicked or lost a batch before, and was thrown away";
      const objects = repo.objects();

      assert.equal(caughtOwn, true);
      assert.deepEqual(
        [thrownBy(() => reader.step(empty, 1)), byId(other.step(otherPack, MAX).objects.map(asRead)), binding.hashObject("blob", Buffer.from("x"))],
        [{ code: code("poisoned"), blame: "host", isLimit: false, message }, byId([...objects].map(([id, o]) => asGit(id, o))), "c1b0730e0133447badcfd47fd144e254807b06e1"],
      );
    });

    test("a call made while a call on the same reader runs, from a setter on Object.prototype, throws the binding's busy, and the outer call's answer is right", () => {
      const pack = repo.pack(["main", "v1"]);
      const bad = Buffer.from(pack.subarray(0, pack.length - 20));

      bad[14] = 0xff;

      const cases: [Uint8Array, (r: PackIngestType, bytes: Uint8Array) => Batch | void][] = [
        [pack, (r, bytes) => r.step(bytes, MAX)],
        [Buffer.from("not a pack at all, not at all, no"), (r, bytes) => r.step(bytes, MAX)],
        [Buffer.concat([bad, createHash("sha1").update(bad).digest()]), (r, bytes) => r.step(bytes, MAX)],
        [pack, (r) => r.noBase()],
      ];

      const plain = cases.map(([bytes, call]) => answerOf(() => call(reading(bytes), bytes)));
      const inner: string[] = [];

      let calling = false;

      const withSetters = cases.map(([bytes, call]) => {
        const r = reading(bytes);
        const everyMethod = [() => r.step(bytes, 1), () => r.noBase(), () => r.giveBase("blob", Buffer.alloc(0)), () => r.charged(), () => r.close()];

        const callEveryMethod = () => {
          if (calling) return;

          calling = true;
          inner.push(...everyMethod.map(thrownBy).map((t) => (t === "nothing thrown" ? t : t.code)));
          calling = false;
        };

        return answerOf(() => settingCalls(SET_BY_THE_BINDING, callEveryMethod, () => call(r, bytes)));
      });

      assert.deepEqual(withSetters, plain);
      assert.ok(inner.length > 0, "no setter ran");
      assert.deepEqual(new Set(inner), new Set([code("busy")]));
    });
  });

  describe(`${name}: PackIngest's errors`, () => {
    const limited = (limits: Partial<PackLimits>) => ({ ...WIDE, ...limits });
    const ingest = reading;
    const firstStep = (bytes: Uint8Array, limits = WIDE) => ingest(bytes, limits).step(bytes, MAX);
    let repo: Repo;
    let pack: Buffer;

    before(() => {
      repo = new Repo();
      pack = repo.pack(["main", "v1"], "--delta-base-offset");
    });

    after(() => repo?.remove());

    test("of the first pass are the first step's, which the constructor does not throw, and what it charged by then is charged", () => {
      const reader = ingest(pack, limited({ maxObjectBytes: 100 }));

      assert.deepEqual(thrownBy(() => reader.step(pack, MAX)), thrownBy(() => reader.step(pack, MAX)));
      assert.equal(reader.charged(), 0);

      const total = ingest(pack, limited({ maxTotalBytes: 300 }));
      const refused = thrownBy(() => total.step(pack, MAX));

      assert.ok(refused !== "nothing thrown" && refused.code === "pack.total_too_large");
      assert.ok(total.charged() > 0 && total.charged() <= 300, String(total.charged()));
    });

    test("each has the core's code, whether it is a limit, and the core's message", () => {
      const flipped = Buffer.from(pack);

      flipped[40] = (flipped[40] ?? 0) ^ 1;

      const cases: [string, () => void, Thrown][] = [
        ["not a pack", () => firstStep(Buffer.from("not a pack at all, not at all, no")), { code: "pack.not_a_pack", blame: "input", isLimit: false, message: "not a packfile" }],
        ["a bad checksum", () => firstStep(flipped), { code: "pack.bad_checksum", blame: "input", isLimit: false, message: "pack checksum mismatch" }],
        ["a pack over its limit", () => firstStep(pack, limited({ maxPackBytes: 1024 })), { code: "pack.too_large", blame: "limit", isLimit: true, message: `a pack of ${(pack.length / 2 ** 20).toFixed(1)} MiB, over the limit of 0.0009765625 MiB` }],
        ["too many objects", () => firstStep(pack, limited({ maxObjects: 3 })), { code: "pack.too_many_objects", blame: "limit", isLimit: true, message: `${pack.readUInt32BE(8)} objects, over the limit of 3 in one push` }],
        ["an object over its limit", () => firstStep(pack, limited({ maxObjectBytes: 100 })), { code: "pack.object_too_large", blame: "limit", isLimit: true, message: "pack entry at 12: an object of 0.0 MiB, over the limit of 0.000095367431640625 MiB per file" }],
        ["too much to inflate", () => firstStep(pack, limited({ maxTotalBytes: 100 })), { code: "pack.total_too_large", blame: "limit", isLimit: true, message: "the pack costs over 0.000095367431640625 MiB to read, at the entry at 12" }],
        // SAFETY: the type says what JavaScript may pass; this case passes what it may not.
        ["an unknown kind of base", () => ingest(pack).giveBase("bloby" as Kind, Buffer.alloc(0)), { code: code("bad_kind"), blame: "host", isLimit: false, message: "an object's type is blob, tree, commit or tag" }],
        ["a base nobody asked for", () => ingest(pack).noBase(), { code: "pack.unasked_base", blame: "host", isLimit: false, message: "a base was given when none was asked for" }],
      ];

      for (const [what, fn, want] of cases) assert.deepEqual(thrownBy(fn), want, what);
    });

    test("a step handed other bytes than the pack it was made with throws pack.other_pack, blamed on the host, and the read stays refused", () => {
      const reader = ingest(pack);
      const other = { code: "pack.other_pack", blame: "host", isLimit: false, message: "a step was handed other bytes than the pack it reads" };

      assert.deepEqual([thrownBy(() => reader.step(pack.subarray(0, pack.length - 1), MAX)), thrownBy(() => reader.step(pack, MAX))], [other, other]);
    });

    test("a zlib error carries its cause's code", () => {
      const bad = Buffer.from(pack.subarray(0, pack.length - 20));

      bad[14] = 0xff;

      const resigned = Buffer.concat([bad, createHash("sha1").update(bad).digest()]);
      const error = thrownBy(() => firstStep(resigned));

      assert.deepEqual(error, { code: "pack.zlib", causeCode: "zlib.corrupt", blame: "input", isLimit: false, message: "pack entry at 12: not a zlib stream, or a corrupt one" });
    });

    test("a base that is not the one asked for is refused, and the read stays refused", () => {
      const thin = repo.pack(["main", "^main~1"], "--thin");
      const reader = ingest(thin);
      let next = reader.step(thin, MAX).next;

      while ("more" in next) next = reader.step(thin, MAX).next;

      assert.ok("need" in next);

      const wrong = thrownBy(() => reader.giveBase("blob", Buffer.from("not it\n")));
      const id = createHash("sha1").update("blob 7\0not it\n").digest("hex");

      assert.deepEqual(wrong, { code: "pack.wrong_base", blame: "host", isLimit: false, message: `base ${next.need} was asked for and ${id} given` });
      assert.deepEqual(thrownBy(() => reader.step(thin, MAX)), wrong);
    });

    test("a base of 2 GiB refused for its length (not asked for, over the total, over the room) is refused as the core refuses it, never copied", () => {
      const big = new Uint8Array(2 ** 31);
      const thin = repo.pack(["main", "^main~1"], "--thin");

      const asking = (limits: Partial<PackLimits>) => {
        const reader = ingest(thin, limited(limits));
        let next = reader.step(thin, MAX).next;

        while ("more" in next) next = reader.step(thin, MAX).next;

        return { reader, need: "need" in next ? next.need : "nothing" };
      };

      const total = asking({ maxTotalBytes: 2 ** 30 });
      const room = asking({ maxBaseBytes: 2 ** 30 });
      const one = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };

      assert.deepEqual(
        [
          thrownBy(() => ingest(Buffer.alloc(0), one).giveBase("blob", big)),
          thrownBy(() => total.reader.giveBase("blob", big)),
          thrownBy(() => room.reader.giveBase("blob", big)),
        ],
        [
          { code: "pack.unasked_base", blame: "host", isLimit: false, message: "a base was given when none was asked for" },
          { code: "pack.total_too_large", blame: "limit", isLimit: true, message: `the pack costs over 1024 MiB to read, at the base ${total.need}` },
          { code: "pack.bases_too_large", blame: "limit", isLimit: true, message: `the pack's delta bases need over 1024 MiB held at once, at the base ${room.need}` },
        ],
      );
    });

    test("a pack of 4 GiB or more over its limit is refused by its length on the first step, as a limit, never copied", () => {
      const one = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };

      const refusals = [2 ** 32, 2 ** 32 + 4].map((size) => {
        const bytes = new Uint8Array(size);
        const reader = new binding.PackIngest(one, bytes);

        return [thrownBy(() => reader.step(bytes, 1)), reader.charged()];
      });

      assert.deepEqual(refusals, [
        [{ code: "pack.too_large", blame: "limit", isLimit: true, message: "a pack of 4096.0 MiB, over the limit of 0.00000095367431640625 MiB" }, 0],
        [{ code: "pack.too_large", blame: "limit", isLimit: true, message: "a pack of 4096.0 MiB, over the limit of 0.00000095367431640625 MiB" }, 0],
      ]);
    });

    test("a limit or a budget that is not a whole number from 0 to 2^53 - 1 is refused, Infinity too", () => {
      const refused = (name: string) => ({ code: code("bad_number"), blame: "host", isLimit: false, message: `${name} must be a whole number from 0 to 2^53 - 1 that its field holds` });

      for (const n of [-1, 0.5, Number.NaN, Infinity, 2 ** 53]) {
        assert.deepEqual(thrownBy(() => ingest(pack, limited({ maxTotalBytes: n }))), refused("maxTotalBytes"), String(n));
        assert.deepEqual(thrownBy(() => ingest(pack).step(pack, n)), refused("budget"), String(n));
      }

      assert.deepEqual(thrownBy(() => ingest(pack, limited({ maxObjects: 2 ** 32 }))), refused("maxObjects"));
      assert.deepEqual(ingest(pack, limited({ maxObjects: 2 ** 32 - 1 })).charged() > 0, true);
    });

    test("a size is taken up to MAX_SIZE (2^53 - 1) and refused past it; maxTotalBytes up to 2^53 - 1", () => {
      const max = binding.MAX_SIZE;
      const over = (field: string) => ({ code: code("bad_number"), blame: "host", isLimit: false, message: `${field} must be a whole number from 0 to 2^53 - 1 that its field holds` });
      const sizes = ["maxPackBytes", "maxObjectBytes", "maxBaseBytes"] as const;

      assert.equal(max, 2 ** 53 - 1);

      for (const field of sizes) {
        assert.deepEqual(ingest(pack, limited({ [field]: max })).step(pack, max).next, { done: pack.readUInt32BE(8) }, field);
        assert.deepEqual(thrownBy(() => ingest(pack, limited({ [field]: max + 1 }))), over(field), field);
      }

      assert.deepEqual(thrownBy(() => ingest(pack).step(pack, max + 1)), over("budget"));
      assert.equal(ingest(pack, limited({ maxTotalBytes: 2 ** 53 - 1 })).charged() > 0, true);
    });
  });
