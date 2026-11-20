// What a WebAssembly instance's memory does, which grows and never shrinks: it keeps what one pack
// took for good, and reuses it for every pack after, read, refused or closed; a base refused for
// its length takes nothing; a reader JavaScript
// forgets is freed when V8 collects it, after which its memory is reused too, but V8 is not told
// what it holds, so forgotten readers wait and grow the memory meanwhile; and a push's body is
// copied only as far as the reading's bound reaches. Measured on an Apple M4
// Pro, 2026-11-19, release build: a new instance holds 1.1 MiB; after one pack of 1, 8 and 32 MiB
// read to its end, 4.3, 14.4 and 38.4 MiB; after 40 packs of 32 MiB one after another (read,
// refused for want of a base, closed, or each in turn), what the first left, 38.4 MiB (33.2 when
// closed unread); 40 forgotten with no collection forced, 354 to 386 MiB; with collections after
// each, 33.2 to 97.3 MiB (the newest readers' copies may be alive beside those freed and reused).
// Skipped, saying so, until scripts/build-wasm.sh has built the binding.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { type Glue, bind } from "../instance.js";
import { bigPack } from "../../../test/bindings/packs.js";

const dir = new URL("../pkg/", import.meta.url);
const built = existsSync(new URL("grove_format_wasm_bg.wasm", dir));
const skip = built ? false : "the WebAssembly binding is not built: run scripts/build-wasm.sh";
const MiB = 1 << 20;

/** The binding over a glue module, and so an instance, of its own. */
async function fresh() {
  const glue: Glue = await import(`${new URL("grove_format_wasm.js", dir).href}?${Math.random()}`);

  return bind(glue, readFileSync(new URL("grove_format_wasm_bg.wasm", dir)));
}

test("an instance keeps the memory one 32 MiB pack took, and 40 more packs one after another, read, refused or closed, take nothing more", { skip }, async () => {
  if (!built) return;

  const { api, memoryBytes } = await fresh();
  const pack = bigPack(true);
  const limits = { maxPackBytes: api.MAX_SIZE, maxObjectBytes: api.MAX_SIZE, maxObjects: 2 ** 32 - 1, maxTotalBytes: 2 ** 53 - 1, maxBaseBytes: api.MAX_SIZE };
  const seen: number[] = [];

  for (let i = 0; i < 41; i++) {
    const reader = new api.PackIngest(limits, pack);
    let next = reader.step(8 * MiB).next;

    while ("more" in next) next = reader.step(8 * MiB).next;

    // Ended in turn: refused for want of the base, read to its end with it, closed at the question.
    if (i % 3 === 0) {
      reader.noBase();
      assert.throws(() => reader.step(8 * MiB));
    } else if (i % 3 === 1) {
      reader.giveBase("blob", Buffer.from("hello"));

      while (!("done" in reader.step(8 * MiB).next));
    } else reader.close();

    if (i === 0 || i === 40) seen.push(memoryBytes());
  }

  const [first = 0, last = 0] = seen;

  // Measured 38.4 MiB, debug and release alike: the copy of the pack, an object of 1 MiB at a time
  // and the module's own. The bound of 40 MiB misses a regression that keeps less than 1.6 MiB
  // more (an object's vector or two), and catches a second copy of the pack or of a batch; the
  // last is the first to the byte, which catches any growth from one pack to the next.
  assert.deepEqual([first >= 32 * MiB, first < 40 * MiB, last], [true, true, first], `${first / MiB} MiB, then ${last / MiB} MiB`);
});

// Before the core checked a base's length before reserving its copy, each of these grew the
// instance by 16 MiB, for good.
test("a base refused for its length is never copied in: five unasked bases of 16 MiB leave the instance's memory as it was", { skip }, async () => {
  if (!built) return;

  const { api, memoryBytes } = await fresh();
  const one = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };

  api.hashObject("blob", Buffer.from("x"));

  const start = memoryBytes();

  const refused = Array.from({ length: 5 }, () => {
    try {
      new api.PackIngest(one, Buffer.alloc(0)).giveBase("blob", Buffer.alloc(16 * MiB));

      return "nothing thrown";
    } catch (e) {
      return e instanceof Error && "code" in e ? e.code : e;
    }
  });

  assert.deepEqual([refused, memoryBytes()], [Array.from({ length: 5 }, () => "pack.unasked_base"), start]);
});

// The addon reads a body where it lies; this binding copies it, but only as far as the bound
// reaches (`bodyReach`): the commands and what of the pack lies within that reach, not all of it.
test("a push's body is copied only as far as its bound reaches: five bodies of 16 MiB of pack after their commands, within a bound of 1 MiB, grow the instance's memory by less than 2 MiB", { skip }, async () => {
  if (!built) return;

  const { api, memoryBytes } = await fresh();
  const pkt = (s: string) => Buffer.concat([Buffer.from((s.length + 4).toString(16).padStart(4, "0")), Buffer.from(s)]);
  const commands = Buffer.concat([pkt(`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/x\n`), Buffer.from("0000")]);
  const body = Buffer.concat([commands, Buffer.from("PACK"), Buffer.alloc(16 * MiB)]);
  const bound = { lines: 1000, bytes: 1 << 20 };

  const start = memoryBytes();
  const ends = Array.from({ length: 5 }, () => api.readPush(bound, body).end);

  // The copy of each is the bound's 1 MiB and 4 bytes, which the next reuses.
  assert.deepEqual([ends, memoryBytes() - start < 2 * MiB], [Array.from({ length: 5 }, () => commands.length), true]);
});

/** The instance's memory, in MiB, after 40 readers of a 32 MiB pack are made and forgotten in a child Node, with a collection after each if `collect`. */
function forgetting(collect: boolean): number {
  const script = `
    import { readFileSync } from "node:fs";
    import { createHash, randomBytes } from "node:crypto";
    import { deflateSync } from "node:zlib";
    import { bind } from ${JSON.stringify(new URL("../instance.js", import.meta.url).href)};

    const glue = await import(${JSON.stringify(new URL("grove_format_wasm.js", dir).href)});
    const { api, memoryBytes } = bind(glue, readFileSync(new URL(${JSON.stringify(new URL("grove_format_wasm_bg.wasm", dir).href)})));
    // 32 blobs under 1 MiB, stored: a pack of 32 MiB.
    const entries = [Buffer.from([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 32])];

    for (let i = 0; i < 32; i++) {
      const data = randomBytes((1 << 20) - 64);
      // The entry's header: a blob's type and its size, 4 bits then 7 a byte, as packs.ts writes it.
      const head = [0x30 | (data.length & 15)];

      for (let rest = data.length >> 4; rest > 0; rest >>= 7) {
        head[head.length - 1] |= 0x80;
        head.push(rest & 0x7f);
      }

      entries.push(Buffer.from(head), deflateSync(data, { level: 0 }));
    }

    const body = Buffer.concat(entries);
    const pack = Buffer.concat([body, createHash("sha1").update(body).digest()]);
    const limits = { maxPackBytes: api.MAX_SIZE, maxObjectBytes: api.MAX_SIZE, maxObjects: 32, maxTotalBytes: 2 ** 53 - 1, maxBaseBytes: api.MAX_SIZE };

    // Each reader holds its copy: its first step would read the pack (charged counts what the first pass found).
    if (new api.PackIngest(limits, pack).charged() !== 32 * ((1 << 20) - 64)) throw new Error("the pack was refused");

    for (let i = 0; i < 40; i++) {
      new api.PackIngest(limits, pack);

      // A collection, then a turn of the loop for the finalizers it queued, twice.
      for (let round = 0; round < (${collect} ? 2 : 1); round++) {
        if (${collect}) globalThis.gc();

        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    console.log(memoryBytes() / (1 << 20));
  `;

  const child = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], { encoding: "utf8" });

  if (child.status !== 0) throw new Error(child.stderr);

  return Number(child.stdout.trim());
}

// Measured: 33.2 to 97.3 MiB with collections after each reader (one copy to three: the newest
// reader's, made before the finalizers of the ones before it have run, beside those reused; 65.3
// in twelve runs four at a time, 2026-11-20, debug build; the most under the load of the whole
// suite), 354 to 386 MiB without. The bound of 120 MiB, 1.2 times the most measured, misses a
// regression that leaves up to three forgotten readers' copies more alive than now, and catches
// readers never freed (40 copies, 1.25 GiB) or freed only after several more are made; the bound of
// 300, 1.2 times under the least, holds the statement that forgotten readers wait, and would miss
// nothing a regression could do (V8 collecting them sooner is no regression).
test("a forgotten reader is freed when V8 collects it, and its memory reused; without collections forgotten readers wait and grow the instance", { skip }, () => {
  if (!built) return;

  const collected = forgetting(true);
  const waiting = forgetting(false);

  assert.deepEqual([collected < 120, waiting > 300], [true, true], `${collected} MiB collected, ${waiting} MiB waiting`);
});

// The glue copies a string into the module before the Rust sees it, so the loader hands on a name
// longer than any kind (or special file) the Rust takes as an empty one, which the Rust refuses the
// same way: "Ā" is two bytes in UTF-8, and 2^26 of them grew a new instance by 256 MiB for good.
test("a kind or a special file's name longer than any the binding takes is refused as one it does not know, and copies nothing in: the memory does not grow", { skip }, async () => {
  if (!built) return;

  const { api, memoryBytes } = await fresh();
  // SAFETY: the types say what JavaScript may pass; these pass what they may not.
  const kind = "Ā".repeat(2 ** 26) as "blob";
  // SAFETY: as above.
  const special = "Ā".repeat(2 ** 26) as "gitmodules";
  const x = Buffer.from("x");
  const limits = { maxPackBytes: 64, maxObjectBytes: 64, maxObjects: 1, maxTotalBytes: 64, maxBaseBytes: 64 };
  const reader = new api.PackIngest(limits, Buffer.alloc(0));
  const start = memoryBytes();

  const codeOf = (call: () => void): string => {
    try {
      call();

      return "nothing thrown";
    } catch (e) {
      return e instanceof Error && "code" in e ? String(e.code) : String(e);
    }
  };

  assert.deepEqual(
    [
      codeOf(() => api.hashObject(kind, x)),
      codeOf(() => api.checkObject(kind, x)),
      codeOf(() => reader.giveBase(kind, x)),
      codeOf(() => api.checkSpecial(special, x)),
      memoryBytes(),
    ],
    ["wasm.bad_kind", "wasm.bad_kind", "wasm.bad_kind", "wasm.bad_special", start],
  );
});
