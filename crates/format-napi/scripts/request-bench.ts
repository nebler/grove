import { randomBytes } from "node:crypto";
import { readFetchV2, refsWanted, sideband } from "../index.js";
import { DELIM, FLUSH, pkt } from "../../../packages/store/src/format/requests.js";

const RUNS = 3;
const BOUND = { lines: 1 << 20, bytes: 2 ** 32 };
const hex = () => randomBytes(20).toString("hex");

const fetch = Buffer.concat([pkt("command=fetch\n"), pkt("agent=git/2.50.1\n"), DELIM, pkt(`want ${hex()}\n`), ...Array.from({ length: 256 }, () => pkt(`have ${hex()}\n`)), pkt("ofs-delta\n"), FLUSH]);
const names = Array.from({ length: 30_000 }, (_, i) => `refs/heads/branch-${String(i).padStart(5, "0")}`);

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

const wanted = () => {
  const read = readFetchV2(BOUND, lsRefs);

  if (read.command !== "ls-refs") throw new Error("not ls-refs");

  const flags = refsWanted(BOUND, lsRefs, Buffer.from(["HEAD", ...names].map((n) => `${n}\0`).join("")));

  return Array.from(flags, (f) => f === 1).filter(Boolean).length;
};

const fetched = (r: ReturnType<typeof readFetchV2>) => (r.command === "fetch" ? r.haves.length : -1);

timed("v2 fetch, 256 haves, x 10,000", () => {
  let n = 0;

  for (let i = 0; i < 10_000; i++) n += fetched(readFetchV2(BOUND, fetch));

  return n;
});

timed("ls-refs, 30,000 prefixes and refs, x 20", () => Array.from({ length: 20 }, wanted).reduce((a, b) => a + b, 0));

timed("100 MiB in side-band, 1 MiB chunks", () => {
  let n = 0;

  for (const c of chunks) n += sideband(1, c, 65520).length;

  return n;
});
