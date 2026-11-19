// What a WebAssembly instance's memory does, which grows and never shrinks: it keeps what one pack
// took for good, and reuses it for every pack after, read, refused or closed; a reader JavaScript
// forgets is freed when V8 collects it, after which its memory is reused too, but V8 is not told
// what it holds, so forgotten readers wait and grow the memory meanwhile. Measured on an Apple M4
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

  // It held the copy of the pack, and less than half as much again; then the same, to the byte.
  assert.deepEqual([first >= 32 * MiB, first < 48 * MiB, last], [true, true, first], `${first / MiB} MiB, then ${last / MiB} MiB`);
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
// reader's, made before the finalizers of the ones before it have run, beside those reused; the
// most under the load of the whole suite), 354 MiB without. The bounds are 1.4 times over the one
// and 1.8 times under the other.
test("a forgotten reader is freed when V8 collects it, and its memory reused; without collections forgotten readers wait and grow the instance", { skip }, () => {
  if (!built) return;

  const collected = forgetting(true);
  const waiting = forgetting(false);

  assert.deepEqual([collected < 136, waiting > 200], [true, true], `${collected} MiB collected, ${waiting} MiB waiting`);
});
