// What reading a request and writing a pack's side-band packets cost through the TypeScript and
// through the addon, three runs each: a v2 fetch with 256 haves (10,000 times), an ls-refs with
// 30,000 prefixes matched against 30,000 refs (20 times, the reading and the matching, as
// git-http.ts asks: the addon reads the request twice, once for what it asks and once for its
// prefixes), and 100 MiB through `sideband` in 1 MiB chunks, as git-http.ts gathers a pack.
// Build the addon with `scripts/build-addon.sh --release` first: a debug build measures
// unoptimised Rust.
// Usage: pnpm --filter grove-format-napi bench:requests
import { randomBytes } from "node:crypto";
import { readFetchV2 as rustFetchV2, refsWanted, sideband as rustSideband } from "../index.js";
import { Meter } from "../../../packages/store/src/meter.js";
import { DELIM, FLUSH, pkt, sideband as tsSideband } from "../../../packages/store/src/format/pktline.js";
import { readFetchV2 as tsFetchV2 } from "../../../packages/store/src/format/request.js";

const RUNS = 3;
const BOUND = { lines: 1 << 20, bytes: 2 ** 32 };
const meter = () => new Meter({ bytes: 2 ** 32, items: 1 << 20, reach: Infinity });
const hex = () => randomBytes(20).toString("hex");

const fetch = Buffer.concat([pkt("command=fetch\n"), pkt("agent=git/2.50.1\n"), DELIM, pkt(`want ${hex()}\n`), ...Array.from({ length: 256 }, () => pkt(`have ${hex()}\n`)), pkt("ofs-delta\n"), FLUSH]);
const names = Array.from({ length: 30_000 }, (_, i) => `refs/heads/branch-${String(i).padStart(5, "0")}`);

// Every other ref's own name, and as many others no ref starts.
const prefixes = names.map((n, i) => (i % 2 === 0 ? n : `refs/tags/t${i}`));
const lsRefs = Buffer.concat([pkt("command=ls-refs\n"), DELIM, pkt("peel\n"), ...prefixes.map((p) => pkt(`ref-prefix ${p}\n`)), FLUSH]);
const pack = randomBytes(100 << 20);
const chunks = Array.from({ length: 100 }, (_, i) => pack.subarray(i << 20, (i + 1) << 20));

function timed(name: string, run: () => number) {
  const times: string[] = [];
  let checked = 0;

  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();

    checked = run();
    times.push(`${(performance.now() - start).toFixed(0)} ms`);
  }

  console.log(`${name.padEnd(44)} ${times.join("  ")}   (${checked})`);
}

const tsWanted = () => {
  const read = tsFetchV2(lsRefs, meter());

  if (read.command !== "ls-refs") throw new Error("not ls-refs");

  return read.prefixes.wanted(["HEAD", ...names]).filter(Boolean).length;
};

const rustWanted = () => {
  const read = rustFetchV2(BOUND, lsRefs);

  if (read.command !== "ls-refs") throw new Error("not ls-refs");

  const flags = refsWanted(BOUND, lsRefs, Buffer.from(["HEAD", ...names].map((n) => `${n}\0`).join("")));

  return Array.from(flags, (f) => f === 1).filter(Boolean).length;
};

// Both must agree before either is timed.
const fetched = (r: ReturnType<typeof rustFetchV2> | ReturnType<typeof tsFetchV2>) => (r.command === "fetch" ? r.haves.length : -1);

if (fetched(tsFetchV2(fetch, meter())) !== fetched(rustFetchV2(BOUND, fetch)) || tsWanted() !== rustWanted()) throw new Error("the two disagree");

if (Buffer.compare(Buffer.concat([...tsSideband(1, chunks[0] ?? pack, 65520)]), Buffer.from(rustSideband(1, chunks[0] ?? pack, 65520))) !== 0) throw new Error("the packets differ");

timed("v2 fetch, 256 haves, x 10,000: typescript", () => {
  let n = 0;

  for (let i = 0; i < 10_000; i++) n += fetched(tsFetchV2(fetch, meter()));

  return n;
});

timed("v2 fetch, 256 haves, x 10,000: addon", () => {
  let n = 0;

  for (let i = 0; i < 10_000; i++) n += fetched(rustFetchV2(BOUND, fetch));

  return n;
});

timed("ls-refs, 30,000 prefixes and refs, x 20: typescript", () => Array.from({ length: 20 }, tsWanted).reduce((a, b) => a + b, 0));

timed("ls-refs, 30,000 prefixes and refs, x 20: addon", () => Array.from({ length: 20 }, rustWanted).reduce((a, b) => a + b, 0));

timed("100 MiB in side-band, 1 MiB chunks: typescript", () => {
  let n = 0;

  for (const c of chunks) for (const p of tsSideband(1, c, 65520)) n += p.length;

  return n;
});

timed("100 MiB in side-band, 1 MiB chunks: addon", () => {
  let n = 0;

  for (const c of chunks) n += rustSideband(1, c, 65520).length;

  return n;
});
