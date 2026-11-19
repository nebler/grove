// What a crossing into the addon costs: the time to hash 100,000 blobs of 1 KiB and 1,000 blobs
// of 1 MiB through the TypeScript and through the addon, three runs each. Build the addon with
// `scripts/build-addon.sh --release` first: a debug build measures unoptimised Rust.
// Usage: pnpm --filter grove-format-napi bench
import { randomBytes } from "node:crypto";
import { hashObject as rust } from "../index.js";
import { hashObject as ts } from "../../../packages/store/src/format/objects.js";

const RUNS = 3;

const cases = [
  { name: "100,000 x 1 KiB", blobs: Array.from({ length: 100_000 }, () => randomBytes(1024)) },
  { name: "1,000 x 1 MiB", blobs: Array.from({ length: 1_000 }, () => randomBytes(1 << 20)) },
];

const impls = [
  { name: "typescript", hash: ts },
  { name: "addon", hash: rust },
];

for (const { name, blobs } of cases) {
  // Both must agree before either is timed.
  for (const blob of blobs.slice(0, 10)) if (ts("blob", blob) !== rust("blob", blob)) throw new Error("the two disagree");

  for (const impl of impls) {
    const times: string[] = [];

    for (let run = 0; run < RUNS; run++) {
      const start = performance.now();

      for (const blob of blobs) impl.hash("blob", blob);

      times.push(`${(performance.now() - start).toFixed(0)} ms`);
    }

    console.log(`${name.padEnd(16)} ${impl.name.padEnd(11)} ${times.join("  ")}`);
  }
}
