// Writes crates/format/tests/git-deltas.bin: every delta of a pack real git made, with its base
// and the object it makes, for the Rust crate's test. The TypeScript pack reader takes the pack
// apart, so the Rust delta code is checked against git's deltas before a Rust pack reader exists.
//
//   pnpm tsx packages/store/scripts/delta-vectors.ts
import { writeFileSync } from "node:fs";
import { ingestPack } from "../src/format/pack-read.js";
import type { StoredDelta, StoredObject } from "../src/format/pack.js";
import { decompress } from "../src/format/zlib.js";
import { Git } from "../test/oracle.js";
import { meterOf } from "../test/repos.js";

const OUT = new URL("../../../crates/format/tests/git-deltas.bin", import.meta.url);

/** `bytes` after its length as 4 bytes, lowest first. */
function sized(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);

  length.writeUInt32LE(bytes.length);

  return Buffer.concat([length, bytes]);
}

const git = new Git();
const lines = Array.from({ length: 400 }, (_, i) => `line ${i}`);

// One file edited in place, commit after commit, so git stores its versions as deltas.
for (let i = 0; i < 6; i++) {
  lines[i * 60] = `edited in commit ${i}`;
  lines.push(`added in commit ${i}`);
  git.write("big.txt", `${lines.join("\n")}\n`);
  git.commit(`commit ${i}`);
}

const objects = new Map<string, StoredObject>();
const deltas = new Map<string, StoredDelta>();

await ingestPack(git.pack(["main"], "--delta-base-offset"), async () => null, async (o, delta) => {
  objects.set(o.oid, o);

  if (delta) deltas.set(o.oid, delta);
}, { maxObjectBytes: Infinity, maxObjects: Infinity }, meterOf());

git.remove();

const cases: Buffer[] = [];

for (const [oid, delta] of deltas) {
  const base = objects.get(delta.base);
  const result = objects.get(oid);

  if (!base || !result) throw new Error(`delta ${oid} without its base or its result`);

  cases.push(sized(decompress(base.z, base.size)), sized(decompress(delta.z, delta.size)), sized(decompress(result.z, result.size)));
}

if (deltas.size === 0) throw new Error("git made no deltas");

const bytes = Buffer.concat(cases);

writeFileSync(OUT, bytes);

console.log(`${deltas.size} deltas, ${bytes.length} bytes`);
