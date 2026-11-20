// The JavaScript half of idmap_bench.rs: a Set of fresh 40-character hex strings, as the
// TypeScript's walks keep ids, built of a million in batches and asked three million times.
// Run with `node --expose-gc`; scripts/bench-idmap.sh does.
import { createHash } from "node:crypto";

const IDS = 1_000_000;
const LOOKUPS = 3_000_000;

/** The `n`th id's 20 bytes, as the Rust makes them: SHA-1s, so spread as real ids are. */
function id(n, into, at) {
  const b = Buffer.alloc(8);

  b.writeBigUInt64LE(BigInt(n));
  createHash("sha1").update("blob 8\0").update(b).digest().copy(into, at);
}

const raw = Buffer.alloc(IDS * 20);
const asked = Buffer.alloc(LOOKUPS * 20);

for (let i = 0; i < IDS; i++) id(i, raw, i * 20);
for (let i = 0; i < LOOKUPS; i++) {
  if (i % 2 === 0) raw.copy(asked, i * 20, ((Math.floor(i / 2) * 7919) % IDS) * 20, ((Math.floor(i / 2) * 7919) % IDS) * 20 + 20);
  else id(IDS + i, asked, i * 20);
}

// Fresh strings, made before the clock starts, as a parse makes them; none hashed yet.
const lookups = Array.from({ length: LOOKUPS }, (_, i) => asked.toString("hex", i * 20, i * 20 + 20));

console.log("batch\tbuild_ms\tlookups_ms\tns_per_lookup\theap_bytes\tbytes_per_id\thits");

for (const batch of [1, 400, 100_000]) {
  globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  const set = new Set();
  let start = performance.now();

  for (let i = 0; i < IDS; i += batch) {
    const end = Math.min(i + batch, IDS);

    // Each id a fresh string, as parsed from a body.
    for (let j = i; j < end; j++) set.add(raw.toString("hex", j * 20, j * 20 + 20));
  }

  const built = performance.now() - start;

  start = performance.now();
  let hits = 0;

  for (const l of lookups) if (set.has(l)) hits++;

  const looked = performance.now() - start;

  globalThis.gc();
  const held = process.memoryUsage().heapUsed - before;

  console.log(`${batch}\t${built.toFixed(0)}\t${looked.toFixed(0)}\t${((looked * 1e6) / LOOKUPS).toFixed(0)}\t${held}\t${(held / IDS).toFixed(1)}\t${hits}`);
  set.clear();
}
