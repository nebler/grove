import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as addon from "../index.js";
import { type PackStore, rustIngestPack } from "../../../packages/store/src/format/ingest.js";
import { unmetered } from "../../../packages/store/src/meter.js";

const STEP_BYTES = 8 << 20;
const PIECE = 64 << 10;
const MAX = Number.MAX_SAFE_INTEGER;
const BUDGETS = [8 << 20, 16 << 20, 32 << 20, 64 << 20, 256 << 20, MAX];
const NO_LIMITS = { maxObjectBytes: Infinity, maxObjects: Infinity };

const ms = (t: number) => `${t.toFixed(0)} ms`;

const mib = (n: number) => (n === MAX ? "no limit" : `${(n / 2 ** 20).toFixed(1)} MiB`);

function packOf(repository: string): Buffer {
  return execFileSync("git", ["-C", repository, "pack-objects", "--revs", "--all", "--stdout", "-q", "--delta-base-offset"], { input: "", maxBuffer: 2 ** 31 });
}

interface Timed {
  total: number;
  longest: number;
  counts: { peakBaseBytes: number; rereads: number; rereadBytes: number };
}

function direct(pack: Buffer, maxBaseBytes: number): Timed {
  const start = performance.now();
  const reader = new addon.PackStream({ maxPackBytes: MAX, maxObjectBytes: MAX, maxObjects: 2 ** 32 - 1, maxTotalBytes: MAX, maxBaseBytes });
  let longest = 0;

  const timed = <T>(call: () => T): T => {
    const before = performance.now();
    const result = call();

    longest = Math.max(longest, performance.now() - before);

    return result;
  };

  const answer = (next: ReturnType<typeof reader.feed>["next"]) => {
    if ("read" in next) timed(() => reader.read(pack.subarray(next.read, next.read + next.len)));

    if ("need" in next) throw new Error(`a pack of --all needs ${next.need}`);

    return "read" in next;
  };

  try {
    for (let at = 0; at < pack.length; at += PIECE) {
      let rest = pack.subarray(at, Math.min(pack.length, at + PIECE));

      for (let again = true; rest.length || again; ) {
        const batch = timed(() => reader.feed(rest, STEP_BYTES));

        rest = rest.subarray(batch.used);
        again = answer(batch.next);
      }
    }

    for (let next = timed(() => reader.finish(STEP_BYTES)).next; !("done" in next); next = timed(() => reader.finish(STEP_BYTES)).next) answer(next);

    return { total: performance.now() - start, longest, counts: reader.counts() };
  } finally {
    reader.close();
  }
}

function memory(pack: Buffer): PackStore {
  return { append: async () => {}, read: async (at, len) => pack.subarray(at, at + len) };
}

async function* pieces(pack: Buffer): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < pack.length; at += PIECE) yield pack.subarray(at, at + PIECE);
}

async function longestBlock(read: () => Promise<{ objects: number }>): Promise<number> {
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

  console.log(`${repository}: a pack of ${mib(pack.length)}, ${pack.readUInt32BE(8)} objects, fed ${PIECE >> 10} KiB at a time`);

  for (const budget of BUDGETS) {
    const r = direct(pack, budget);

    console.log(`  bases ${mib(budget).padStart(9)}: ${ms(r.total).padStart(8)}, longest call ${ms(r.longest)}, ${r.counts.rereads} entries read back (${mib(r.counts.rereadBytes)}), cache peak ${mib(r.counts.peakBaseBytes)}`);
  }

  const blocked = await longestBlock(() => ingest(pieces(pack), memory(pack), async () => null, async () => {}, NO_LIMITS, unmetered()));

  console.log(`  longest without a yield, as a push reads: ${ms(blocked)}`);
}
