import { randomBytes } from "node:crypto";
import { hashObject } from "../index.js";

const RUNS = 3;

const cases = [
  { name: "100,000 x 1 KiB", blobs: Array.from({ length: 100_000 }, () => randomBytes(1024)) },
  { name: "1,000 x 1 MiB", blobs: Array.from({ length: 1_000 }, () => randomBytes(1 << 20)) },
];

for (const { name, blobs } of cases) {
  const times: string[] = [];

  for (let run = 0; run < RUNS; run++) {
    const start = performance.now();

    for (const blob of blobs) hashObject("blob", blob);

    times.push(`${(performance.now() - start).toFixed(0)} ms`);
  }

  console.log(`${name.padEnd(16)} ${times.join("  ")}`);
}
