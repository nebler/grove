import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as addon from "../index.js";
import { type Sink, rustIngestPack } from "../../../packages/store/src/format/ingest.js";
import { unmetered } from "../../../packages/store/src/meter.js";

const RUNS = 3;
const STEP_BYTES = 8 << 20;
const MAX = Number.MAX_SAFE_INTEGER;
const WIDE = { maxPackBytes: MAX, maxObjectBytes: MAX, maxObjects: 2 ** 32 - 1, maxTotalBytes: MAX, maxBaseBytes: MAX };
const NO_LIMITS = { maxObjectBytes: Infinity, maxObjects: Infinity };

const ms = (t: number) => `${t.toFixed(0)} ms`;

function packOf(repository: string, ...flags: string[]): Buffer {
  return execFileSync("git", ["-C", repository, "pack-objects", "--revs", "--all", "--stdout", "-q", ...flags], { input: "", maxBuffer: 2 ** 31 });
}

function peakBases(pack: Buffer): number {
  const reader = new addon.PackIngest(WIDE, pack);

  try {
    while (!("done" in reader.step(pack, STEP_BYTES).next));

    return reader.peakBaseBytes();
  } finally {
    reader.close();
  }
}

const mib = (n: number) => `${(n / 2 ** 20).toFixed(1)} MiB`;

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
    const { next } = reader.step(pack, STEP_BYTES);

    longest = Math.max(longest, performance.now() - before);

    if ("done" in next) break;

    if ("need" in next) throw new Error(`a pack of --all needs ${next.need}`);
  }

  return { total: performance.now() - start, first, longest };
}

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

const ingest = rustIngestPack(addon);

const repositories = process.argv.length > 2 ? process.argv.slice(2) : [fileURLToPath(new URL("../../..", import.meta.url))];

for (const repository of repositories) {
  const pack = packOf(repository);

  console.log(`${repository}: a pack of ${(pack.length / 2 ** 20).toFixed(1)} MiB, ${pack.readUInt32BE(8)} objects`);

  const rust: string[] = [];
  const blocked: string[] = [];

  for (let run = 0; run < RUNS; run++) {
    const r = direct(pack);

    rust.push(`${ms(r.total)} (first pass ${ms(r.first)}, longest step ${ms(r.longest)})`);
  }

  for (let run = 0; run < RUNS; run++) {
    blocked.push(ms(await longestBlock(() => ingest(pack, async () => null, yieldingSink(), NO_LIMITS, unmetered()))));
  }

  console.log(`  addon       ${rust.join("  ")}`);
  console.log(`  longest without a yield, as a push reads: ${blocked.join("  ")}`);

  const pushed = packOf(repository, "--delta-base-offset");

  console.log(`  delta bases held at once at most, as git pushes it (${mib(pushed.length)}): ${mib(peakBases(pushed))}; as above: ${mib(peakBases(pack))}`);
}
