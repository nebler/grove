import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { type Run, type System, runOnce } from "./scale/client.js";
import { differences, steadiness, table } from "./scale/report.js";
import { DEFAULT_KINDS, isKind, workloadOf } from "./scale/workload.js";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const ADDON = "crates/format-napi/grove-format.node";
const MOST_RELEASE_BYTES = 3 << 20;
const WARM_SIZE = 0.25;
const CALIBRATION_BYTES = 128 << 20;

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: {
  against: { type: "string" }, repeats: { type: "string" }, size: { type: "string", default: "1" },
  "round-trip": { type: "string", default: "0" }, "no-git": { type: "boolean", default: false },
  dir: { type: "string", default: join(root, "node_modules/.cache/grove-scale") }, out: { type: "string" },
} });

const usage = `usage: scale-bench.ts [${DEFAULT_KINDS.join(" | ")} | <path of a repository>]...
  [--against <commit>] [--repeats <n>] [--size <times the pushes>] [--round-trip <ms a statement>] [--no-git] [--dir <work>] [--out <results.json>]`;

const positive = (text: string, name: string) => {
  const n = Number(text);

  if (!(n > 0)) throw new Error(`--${name} must be over 0\n${usage}`);

  return n;
};

const inRoot = async (...args: string[]) => (await exec("git", ["-C", root, ...args], { maxBuffer: 2 ** 28 })).stdout.trim();

async function checkout(commit: string, dir: string): Promise<System> {
  const sha = await inRoot("rev-parse", "--verify", `${commit}^{commit}`);
  const to = join(dir, "systems", sha);
  const ready = join(to, ".ready");

  if (!existsSync(ready)) {
    rmSync(to, { recursive: true, force: true });
    mkdirSync(to, { recursive: true });
    await exec("bash", ["-c", 'git -C "$1" archive "$2" | tar -x -C "$3"', "bash", root, sha, to]);
    symlinkSync(join(root, "node_modules"), join(to, "node_modules"));

    for (const name of readdirSync(join(to, "packages"))) {
      const modules = join(root, "packages", name, "node_modules");

      if (existsSync(modules)) cpSync(modules, join(to, "packages", name, "node_modules"), { recursive: true, verbatimSymlinks: true });
    }

    if (await inRoot("diff", "--name-only", sha, "--", "crates/format/src", "crates/format-napi/src", "Cargo.lock", "Cargo.toml") === "") copyFileSync(join(root, ADDON), join(to, ADDON));
    else await exec(join(to, "scripts/build-addon.sh"), ["--release"], { maxBuffer: 2 ** 28 });

    writeFileSync(ready, "");
  }

  rmSync(join(to, "packages/git/scripts/scale"), { recursive: true, force: true });
  cpSync(join(root, "packages/git/scripts/scale"), join(to, "packages/git/scripts/scale"), { recursive: true });

  return { name: `grove ${sha.slice(0, 7)}`, kind: "grove", root: to };
}

async function here(): Promise<System> {
  const sources = ["packages/store/src", "packages/git/src", "crates"];
  const dirty = await inRoot("status", "--porcelain", "--", ...sources);
  const changed = (await inRoot("log", "-1", "--format=%H", "--", ...sources)).slice(0, 7);

  return { name: `grove ${changed}${dirty ? "+" : ""} (here)`, kind: "grove", root };
}

function calibrate(): number {
  const bytes = Buffer.alloc(CALIBRATION_BYTES);
  const t = performance.now();

  createHash("sha256").update(bytes).digest();

  return performance.now() - t;
}

async function main() {
  const kinds = positionals.length ? positionals : DEFAULT_KINDS;
  const unknown = kinds.filter((k) => !isKind(k));

  if (unknown.length) throw new Error(`neither a kind nor a repository: ${unknown.join(", ")}\n${usage}`);

  if (statSync(join(root, ADDON)).size > MOST_RELEASE_BYTES) throw new Error(`${ADDON} is a debug build: run scripts/build-addon.sh --release`);

  const size = positive(options.size, "size");
  const repeats = Math.ceil(positive(options.repeats ?? (options.against === undefined ? "3" : "5"), "repeats"));
  const roundTripMs = Number(options["round-trip"]);
  const dir = resolve(options.dir);
  const current = await here();
  const base = options.against === undefined ? undefined : await checkout(options.against, dir);
  const plainGit: System = { name: "plain git", kind: "git", root };
  const systems = [...(options["no-git"] ? [] : [plainGit]), ...(base ? [base] : []), current];
  const names = systems.map((s) => s.name);
  const started = new Date().toISOString();
  const out = resolve(options.out ?? join(dir, "results", `${started.replace(/[:.]/g, "-")}.json`));
  const warm = await workloadOf("agent", dir, WARM_SIZE);
  const machine = { cpus: `${cpus().length} × ${cpus()[0]?.model ?? "unknown"}`, platform: `${process.platform} ${process.arch}`, memoryMiB: Math.round(totalmem() / 2 ** 20), node: process.version, git: (await exec("git", ["version"])).stdout.trim() };
  const results: { kind: string; pushes: number; packMiB: number; runs: (Run & { load: number; calibrationMs: number })[] }[] = [];
  const reports: string[] = [];

  mkdirSync(join(out, ".."), { recursive: true });

  for (const name of kinds) {
    const workload = await workloadOf(name, dir, size);
    const result: (typeof results)[number] = { kind: workload.kind, pushes: workload.measured, packMiB: workload.packMiB, runs: [] };

    results.push(result);

    for (let repeat = 1; repeat <= repeats; repeat++) {
      for (const system of repeat % 2 ? systems : systems.toReversed()) {
        const load = loadavg()[0] ?? 0;
        const calibrationMs = calibrate();
        const work = join(dir, "run");

        rmSync(work, { recursive: true, force: true });
        mkdirSync(work, { recursive: true });

        const t = performance.now();
        const run = await runOnce(system, repeat, workload, warm, work, roundTripMs);

        result.runs.push({ ...run, load, calibrationMs });
        console.error(`${workload.kind} ${repeat}/${repeats} ${system.name}: ${((performance.now() - t) / 1000).toFixed(1)} s`);
      }
    }

    writeFileSync(out, JSON.stringify({ started, machine, options: { size, repeats, roundTripMs }, systems: names, results }, null, 1));

    const report = [table(`${workload.kind}: ${workload.measured} pushes, ${workload.packMiB.toFixed(1)} MiB of packs`, result.runs, names)];

    if (base) report.push(differences(workload.kind, result.runs, base.name, current.name));

    reports.push(...report);
    console.log(report.join("\n"));
  }

  const footer = [
    `${machine.cpus}, ${machine.platform}, ${machine.memoryMiB} MiB, node ${machine.node}, ${machine.git}; started ${started}; ${repeats} repeats, median (min–max).`,
    ...(roundTripMs > 0 ? [`Each of grove's statements waited ${roundTripMs} ms more, as a round trip to an engine.`] : []),
    steadiness(results.flatMap((r) => r.runs.map((run) => run.calibrationMs))),
  ].join("\n");

  writeFileSync(out.replace(/\.json$/, ".md"), `${reports.join("\n")}\n${footer}\n`);
  console.log(`${footer}\n${out}`);
}

await main();
