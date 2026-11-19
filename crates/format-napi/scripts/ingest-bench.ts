// What reading a push's pack costs through the TypeScript (`ingestPack`) and through the addon
// (`PackIngest`), with a sink that stores nothing: a real repository's whole history as git packs
// it (`git pack-objects --revs --all`), three runs each. For the addon also the first pass alone
// (its constructor, which blocks the event loop as a step does) and the longest single step at the
// store's 8 MiB budget. And for each, read as a push reads it (the addon through the store's
// switch, `rustIngestPack`), the longest stretch without a yield to the event loop: the longest
// Node could not answer anything else. That sink yields as the store's does, once for every 8 MiB
// of bytes stored (a transaction). Build the addon with `scripts/build-addon.sh --release` first.
// Usage: pnpm --filter grove-format-napi bench:ingest [repository...]   (default: this one)
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as addon from "../index.js";
import { ingestPack } from "../../../packages/store/src/format/pack-read.js";
import { type Sink, rustIngestPack } from "../../../packages/store/src/format/switch.js";
import { unmetered } from "../../../packages/store/src/meter.js";

const RUNS = 3;
const STEP_BYTES = 8 << 20;
const MAX = Number.MAX_SAFE_INTEGER;
const WIDE = { maxPackBytes: MAX, maxObjectBytes: MAX, maxObjects: 2 ** 32 - 1, maxTotalBytes: MAX, maxBaseBytes: MAX };
const NO_LIMITS = { maxObjectBytes: Infinity, maxObjects: Infinity };

const ms = (t: number) => `${t.toFixed(0)} ms`;

function packOf(repository: string): Buffer {
  return execFileSync("git", ["-C", repository, "pack-objects", "--revs", "--all", "--stdout", "-q"], { input: "", maxBuffer: 2 ** 31 });
}

async function typescript(pack: Buffer): Promise<number> {
  const start = performance.now();
  const count = await ingestPack(pack, async () => null, async () => {}, NO_LIMITS, unmetered());

  if (count < 0) throw new Error("no count");

  return performance.now() - start;
}

/** The times of a read through the addon: in all, its first pass, and its longest step. */
interface Timed {
  total: number;
  first: number;
  longest: number;
}

function direct(pack: Buffer): Timed {
  const start = performance.now();
  const reader = new addon.PackIngest(WIDE, pack);
  const first = performance.now() - start;
  let longest = 0;

  for (;;) {
    const before = performance.now();
    const { next } = reader.step(STEP_BYTES);

    longest = Math.max(longest, performance.now() - before);

    if ("done" in next) break;

    if ("need" in next) throw new Error(`a pack of --all needs ${next.need}`);
  }

  return { total: performance.now() - start, first, longest };
}

/** A sink that stores nothing and yields as the store's does: once for every 8 MiB stored. */
function yieldingSink(): Sink {
  let size = 0;

  return async (o, delta) => {
    size += o.z.length + (delta?.z.length ?? 0);

    if (size >= STEP_BYTES) {
      size = 0;
      await new Promise(setImmediate);
    }
  };
}

/** The longest stretch in which `read` kept Node's event loop from turning: the longest gap between two turns of a ticker that asks for every turn. */
async function longestBlock(read: () => Promise<number>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  let reading = true;

  const tick = () => {
    const now = performance.now();

    longest = Math.max(longest, now - last);
    last = now;

    if (reading) setImmediate(tick);
  };

  setImmediate(tick);
  await read();
  reading = false;

  return Math.max(longest, performance.now() - last);
}

const ways = {
  typescript: (pack: Buffer) => ingestPack(pack, async () => null, yieldingSink(), NO_LIMITS, unmetered()),
  addon: (pack: Buffer) => rustIngestPack(addon)(pack, async () => null, yieldingSink(), NO_LIMITS, unmetered()),
};

const repositories = process.argv.length > 2 ? process.argv.slice(2) : [fileURLToPath(new URL("../../..", import.meta.url))];

for (const repository of repositories) {
  const pack = packOf(repository);

  console.log(`${repository}: a pack of ${(pack.length / 2 ** 20).toFixed(1)} MiB, ${pack.readUInt32BE(8)} objects`);

  const ts: string[] = [];
  const rust: string[] = [];
  const blocked: Record<keyof typeof ways, string[]> = { typescript: [], addon: [] };

  for (let run = 0; run < RUNS; run++) ts.push(ms(await typescript(pack)));

  for (let run = 0; run < RUNS; run++) {
    const r = direct(pack);

    rust.push(`${ms(r.total)} (first pass ${ms(r.first)}, longest step ${ms(r.longest)})`);
  }

  for (let run = 0; run < RUNS; run++) {
    for (const way of ["typescript", "addon"] as const) blocked[way].push(ms(await longestBlock(() => ways[way](pack))));
  }

  console.log(`  typescript  ${ts.join("  ")}`);
  console.log(`  addon       ${rust.join("  ")}`);
  console.log(`  longest without a yield, as a push reads: typescript ${blocked.typescript.join("  ")}; addon ${blocked.addon.join("  ")}`);
}
