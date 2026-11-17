// Summarizes a V8 .cpuprofile of grove: where the main thread's time went by kind of work, grove's
// own functions by inclusive time (with when each first and last ran, to read phases off), and
// the functions that spent the time themselves.
// Usage: node cpuprofile.mjs <file.cpuprofile> [rows]
import fs from "node:fs";

const [file, rowsArg = "25"] = process.argv.slice(2);
const rows = Number(rowsArg);
const p = JSON.parse(fs.readFileSync(file, "utf8"));
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const parent = new Map();

for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);

const wall = (p.endTime - p.startTime) / 1000;
const deltas = p.timeDeltas;
const at = [];

for (let t = 0, i = 0; i < deltas.length; i++) at.push((t += deltas[i]) / 1000);

// A sample stands for the time until the next one.
const weight = (i) => (i + 1 < deltas.length ? deltas[i + 1] : deltas[i] ?? 0) / 1000;
const short = (url) => url.replace(/^file:\/\//, "").replace(/.*\/packages\//, "").replace(/.*\/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?/, "");
const label = (f) => `${f.functionName || "(anonymous)"} ${f.url ? `${short(f.url)}:${f.lineNumber + 1}` : ""}`.trim();

function kind(id) {
  const leaf = byId.get(id).callFrame;

  if (["(idle)", "(garbage collector)", "(program)"].includes(leaf.functionName)) return leaf.functionName;

  for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
    const { url, functionName } = byId.get(cur).callFrame;

    if (!url) continue;

    if (/zlib/.test(url)) return "zlib (node:zlib)";

    if (/crypto|hash/.test(url) || /hash/i.test(functionName)) return "hashing (node:crypto)";

    if (/rivetkit/.test(url)) return "RivetKit (incl. its SQLite binding)";

    if (/\/store\/src\//.test(url)) return "grove-store JS";

    if (/\/(rivet|artifacts)\/src\//.test(url)) return "grove host JS";

    if (url.startsWith("node:")) return `node internals (${url.split("/")[0]})`;

    return "other dependencies";
  }

  return "native, no JS caller";
}

const kinds = new Map();
const self = new Map();
const incl = new Map();

for (let i = 0; i < p.samples.length; i++) {
  const id = p.samples[i];
  const w = weight(i);

  kinds.set(kind(id), (kinds.get(kind(id)) ?? 0) + w);
  self.set(label(byId.get(id).callFrame), (self.get(label(byId.get(id).callFrame)) ?? 0) + w);

  const seen = new Set();

  for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
    const f = byId.get(cur).callFrame;

    if (!/\/packages\//.test(f.url)) continue;

    const l = label(f);

    if (seen.has(l)) continue;

    seen.add(l);

    const e = incl.get(l) ?? { ms: 0, first: at[i], last: at[i] };

    e.ms += w;
    e.last = at[i];
    incl.set(l, e);
  }
}

const pct = (ms) => `${((100 * ms) / wall).toFixed(1)}%`;
const top = (m, n) => [...m].sort((a, b) => (b[1].ms ?? b[1]) - (a[1].ms ?? a[1])).slice(0, n);

console.log(`profile: ${wall.toFixed(0)} ms, ${p.samples.length} samples\n`);

console.log("by kind of work (the leaf's nearest JS frame)\tms\tshare");

for (const [k, ms] of top(kinds, 99)) console.log(`${k}\t${ms.toFixed(0)}\t${pct(ms)}`);

console.log(`\ngrove's functions, inclusive\tms\tshare\tfirst s\tlast s`);

for (const [l, e] of top(incl, rows)) console.log(`${l}\t${e.ms.toFixed(0)}\t${pct(e.ms)}\t${(e.first / 1000).toFixed(2)}\t${(e.last / 1000).toFixed(2)}`);

console.log("\nself time\tms\tshare");

for (const [l, ms] of top(self, rows)) console.log(`${l}\t${ms.toFixed(0)}\t${pct(ms)}`);
