// What the hostile requests of scripts/e2e.sh's section "hostile input" cost in memory, read by the
// TypeScript (GROVE_FORMAT=ts) and by the addon (rust): each mode in a fresh process, three runs
// each, the requests sent in e2e.sh's order through gitHttp (a push's through Repository.receive,
// as the server does), built by packages/rivet/scripts/hostile.ts's own code. For each run the
// process's peak resident memory (maxRSS, a high-water mark) before the first request, after each,
// and the growth. Build the addon with `scripts/build-addon.sh --release` first: the server runs a
// release build.
// Usage: pnpm --filter grove-format-napi memory:hostile [ts|rust|both ...]   (default: ts rust)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RUNS = 3;
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** One request of e2e.sh's section: hostile.ts's arguments, the repository and service it goes to, and its headers. */
interface Sent {
  args: string[];
  repo: "lim" | "thin";
  service: "git-receive-pack" | "git-upload-pack";
  headers?: Record<string, string>;
}

const GZIP = { "content-encoding": "gzip" };
const V2 = { "git-protocol": "version=2" };

const SENT: Sent[] = [
  { args: ["bomb", "3"], repo: "lim", service: "git-receive-pack" },
  { args: ["bases", "10"], repo: "lim", service: "git-receive-pack" },
  { args: ["bases", "100"], repo: "lim", service: "git-receive-pack" },
  { args: ["zeros", "20", "0"], repo: "thin", service: "git-receive-pack" },
  { args: ["zeros", "20", "20"], repo: "thin", service: "git-receive-pack" },
  { args: ["thin", "40"], repo: "thin", service: "git-receive-pack" },
  { args: ["empty-lines", "64"], repo: "lim", service: "git-receive-pack", headers: GZIP },
  { args: ["empty-lines", "8"], repo: "lim", service: "git-upload-pack", headers: { ...GZIP, ...V2 } },
  { args: ["gzip-fetch", "3"], repo: "lim", service: "git-upload-pack", headers: { ...GZIP, ...V2 } },
];

const mib = (kib: number) => Math.round(kib / 1024);

/** What a child prints: its peak before the first request, and after each, with the answer's start. */
interface Peaks {
  before: number;
  after: { request: string; peak: number; answer: string }[];
}

/** In the child: sends every request in `dir` to two fresh repositories and prints the peak after each, as JSON. */
async function child(dir: string) {
  const { Repository } = await import("../../../packages/store/src/repository.js");
  const { gitHttp } = await import("../../../packages/store/src/git-http.js");
  const { memorySql } = await import("../../../packages/store/test/sqlite.js");
  const limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
  const repos = { lim: new Repository(memorySql(), { limits }), thin: new Repository(memorySql(), { limits }) };

  await repos.lim.init({ defaultBranch: "main" });
  await repos.thin.init({ defaultBranch: "main" });

  const before = mib(process.resourceUsage().maxRSS);
  const after: Peaks["after"] = [];

  for (const [i, s] of SENT.entries()) {
    const body = readFileSync(join(dir, `${i}.req`));
    const request = new Request(`http://x/r.git/${s.service}`, { method: "POST", body: new Uint8Array(body), headers: s.headers ?? {} });
    const { response } = await gitHttp(repos[s.repo], request, { read: true, write: true });
    const text = Buffer.from(await response.arrayBuffer()).toString("latin1");

    after.push({ request: s.args.join(" "), peak: mib(process.resourceUsage().maxRSS), answer: `${response.status} ${text.slice(0, 80).replace(/\n/g, " ")}` });
  }

  console.log(JSON.stringify({ before, after }));
}

/** In the parent: builds the requests once, then runs each mode three times, each in a fresh process. */
function parent(modes: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "grove-hostile-"));

  try {
    for (const [i, s] of SENT.entries()) {
      writeFileSync(join(dir, `${i}.req`), execFileSync("npx", ["tsx", "packages/rivet/scripts/hostile.ts", ...s.args], { cwd: ROOT, maxBuffer: 2 ** 30 }));
    }

    for (const mode of modes) {
      for (let run = 0; run < RUNS; run++) {
        const out = execFileSync("npx", ["tsx", fileURLToPath(import.meta.url), "--child", dir], { cwd: ROOT, env: { ...process.env, GROVE_FORMAT: mode }, maxBuffer: 2 ** 24 });
        // SAFETY: the child is this script, whose last line is `child`'s JSON of this shape.
        const { before, after } = JSON.parse(out.toString().trim().split("\n").at(-1) ?? "{}") as Peaks;
        const last = after.at(-1)?.peak ?? before;

        console.log(`${mode} run ${run + 1}: peak ${before} MiB before, ${last} MiB after, grew by ${last - before} MiB`);

        if (run === 0) for (const a of after) console.log(`    ${a.request.padEnd(16)} peak ${String(a.peak).padStart(5)} MiB   ${a.answer}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);

if (args[0] === "--child" && args[1] !== undefined) await child(args[1]);
else parent(args.length ? args : ["ts", "rust"]);
