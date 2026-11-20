// The JavaScript half of idmap_bench.rs: a Set of fresh 40-character hex strings, as the
// TypeScript's walks keep ids, built of a million in batches and asked three million times.
// Run with `node --expose-gc`; scripts/bench-idmap.sh does.
//
// What is timed is what the Rust times: the build is the inserts alone, of strings made
// before the clock starts (the Rust's ids are made before its clock starts too, as 20 bytes),
// and the lookups are the lookups alone. Every row makes its strings afresh, so none comes
// to a row with its hash already computed and kept by V8 from an earlier row.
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

/** Fresh strings of the ids in `bytes`, as a parse makes them: none hashed yet. */
const strings = (bytes, n) => Array.from({ length: n }, (_, i) => bytes.toString("hex", i * 20, i * 20 + 20));

console.log("batch\tbuild_ms\tlookups_ms\tns_per_lookup\theap_bytes\tbytes_per_id\thits");

for (const batch of [1, 400, 100_000]) {
  // Measured before the strings are made: what is held at the end is the Set and the ids'
  // strings it keeps, as a walk's Set keeps the strings it parsed.
  globalThis.gc();
  const before = process.memoryUsage().heapUsed;
  let ids = strings(raw, IDS);
  const lookups = strings(asked, LOOKUPS);
  const set = new Set();
  let start = performance.now();

  for (let i = 0; i < IDS; i += batch) {
    const end = Math.min(i + batch, IDS);

    for (let j = i; j < end; j++) set.add(ids[j]);
  }

  const built = performance.now() - start;

  start = performance.now();
  let hits = 0;

  for (const l of lookups) if (set.has(l)) hits++;

  const looked = performance.now() - start;

  // The lookups' strings and the array of the ids' are not the Set's: let them go.
  lookups.length = 0;
  ids = undefined;
  globalThis.gc();
  const held = process.memoryUsage().heapUsed - before;

  console.log(`${batch}\t${built.toFixed(0)}\t${looked.toFixed(0)}\t${((looked * 1e6) / LOOKUPS).toFixed(0)}\t${held}\t${(held / IDS).toFixed(1)}\t${hits}`);
  set.clear();
}
