// What each binding of the Rust costs beside the TypeScript, three runs each: hashing 100,000
// blobs of 1 KiB and 1,000 of 1 MiB (as bench.ts), and reading a real repository's whole history
// as one pack with a sink that stores nothing (as ingest-bench.ts, reading directly: the store's
// switch takes the addon alone), with each binding's first pass (its constructor) and longest step
// at the store's 8 MiB budget; then the size of the WebAssembly module. Build both with --release
// first (scripts/build-addon.sh --release, scripts/build-wasm.sh --release): a debug build measures
// unoptimised Rust.
// Usage: pnpm --filter grove-format-napi bench:bindings [repository...]   (default: this one)
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as napi from "../index.js";
import * as wasm from "../../format-wasm/index.js";
import { hashObject as ts } from "../../../packages/store/src/format/objects.js";
import { ingestPack } from "../../../packages/store/src/format/pack-read.js";
import { unmetered } from "../../../packages/store/src/meter.js";

const RUNS = 3;
const STEP_BYTES = 8 << 20;
const NO_LIMITS = { maxObjectBytes: Infinity, maxObjects: Infinity };

const ms = (t: number) => `${t.toFixed(0)} ms`;

const bindings = [
  { name: "addon", binding: napi },
  { name: "wasm", binding: wasm },
];

const hashes = [{ name: "typescript", hash: ts }, ...bindings.map(({ name, binding }) => ({ name, hash: binding.hashObject }))];

for (const { name, blobs } of [
  { name: "100,000 x 1 KiB", blobs: Array.from({ length: 100_000 }, () => randomBytes(1024)) },
  { name: "1,000 x 1 MiB", blobs: Array.from({ length: 1_000 }, () => randomBytes(1 << 20)) },
]) {
  // All must agree before any is timed.
  for (const blob of blobs.slice(0, 10)) if (new Set(hashes.map(({ hash }) => hash("blob", blob))).size !== 1) throw new Error("the three disagree");

  for (const impl of hashes) {
    const times: string[] = [];

    for (let run = 0; run < RUNS; run++) {
      const start = performance.now();

      for (const blob of blobs) impl.hash("blob", blob);

      times.push(ms(performance.now() - start));
    }

    console.log(`hash ${name.padEnd(16)} ${impl.name.padEnd(11)} ${times.join("  ")}`);
  }
}

function packOf(repository: string): Buffer {
  return execFileSync("git", ["-C", repository, "pack-objects", "--revs", "--all", "--stdout", "-q"], { input: "", maxBuffer: 2 ** 31 });
}

/** A read through `binding`: in all, its first pass, its longest step, and the count. */
function read(binding: typeof napi, pack: Buffer) {
  const limits = { maxPackBytes: binding.MAX_SIZE, maxObjectBytes: binding.MAX_SIZE, maxObjects: 2 ** 32 - 1, maxTotalBytes: Number.MAX_SAFE_INTEGER, maxBaseBytes: binding.MAX_SIZE };
  const start = performance.now();
  const reader = new binding.PackIngest(limits, pack);
  const first = performance.now() - start;
  let longest = 0;

  for (;;) {
    const before = performance.now();
    const { next } = reader.step(STEP_BYTES);

    longest = Math.max(longest, performance.now() - before);

    if ("done" in next) return { total: performance.now() - start, first, longest, count: next.done };

    if ("need" in next) throw new Error(`a pack of --all needs ${next.need}`);
  }
}

const repositories = process.argv.length > 2 ? process.argv.slice(2) : [fileURLToPath(new URL("../../..", import.meta.url))];

for (const repository of repositories) {
  const pack = packOf(repository);
  const count = pack.readUInt32BE(8);

  console.log(`${repository}: a pack of ${(pack.length / 2 ** 20).toFixed(1)} MiB, ${count} objects`);

  const times: string[] = [];

  for (let run = 0; run < RUNS; run++) {
    const start = performance.now();

    await ingestPack(pack, async () => null, async () => {}, NO_LIMITS, unmetered());
    times.push(ms(performance.now() - start));
  }

  console.log(`  typescript  ${times.join("  ")}`);

  for (const { name, binding } of bindings) {
    const runs: string[] = [];

    for (let run = 0; run < RUNS; run++) {
      const r = read(binding, pack);

      if (r.count !== count) throw new Error(`${name} read ${r.count} of ${count} objects`);

      runs.push(`${ms(r.total)} (first pass ${ms(r.first)}, longest step ${ms(r.longest)})`);
    }

    console.log(`  ${name.padEnd(11)} ${runs.join("  ")}`);
  }
}

const module = new URL("../../format-wasm/pkg/grove_format_wasm_bg.wasm", import.meta.url);

console.log(`the WebAssembly module: ${statSync(module).size} bytes`);
