import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { promisify } from "node:util";

const mode = process.argv[2];
const read = (file) => readFileSync(file, "utf8");
const run = promisify(execFile);
const git = async (...args) => (await run("git", args, { timeout: 240_000 })).stdout.trim();

function replace(file, text) {
  writeFileSync(file + ".new", text);
  renameSync(file + ".new", file);
}

function prepare() {
  const bundle = read("original.js");
  const source = read(mode.startsWith("patch") ? "src/registry/native-http.ts" : "original.ts");
  const start = "async function pumpResponseBody(";
  const end = "async function convertNativeHttpResponse(";
  const a = bundle.indexOf(start);
  const b = bundle.indexOf(end, a);
  const from = source.indexOf(start);
  const to = source.indexOf("export " + end, from);

  assert.ok(a >= 0 && b > a && from >= 0 && to > from && bundle.slice(a, b).includes("logger2()"));

  const pump = stripTypeScriptTypes(source.slice(from, to)).replaceAll("logger()", "logger2()")
    .replace(/\)\s*\{/, "$&\nglobalThis.grovePumps = (globalThis.grovePumps ?? 0) + 1;\n");

  replace("packages/rivet/node_modules/rivetkit/dist/tsup/mod.js", bundle.slice(0, a) + pump + "\n" + bundle.slice(b));

  const wrapper = read("pumped.ts");
  const signature = "export function pumped(response: Response): Response {";

  assert.ok(wrapper.includes(signature));
  replace("packages/rivet/src/pumped.ts", mode.endsWith("raw") ? wrapper.replace(signature, signature + "\nreturn response;") : wrapper);
}

async function measure(url, head) {
  const destinations = ["one.git", "two.git", "three.git", "four.git"];

  assert.equal(await git("ls-remote", url, "refs/heads/main"), head + "\trefs/heads/main");
  global.gc();

  const peak = { rss: 0, arrayBuffers: 0, heapUsed: 0 };
  const sample = () => {
    const usage = process.memoryUsage();

    for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], usage[key]);
  };

  sample();

  const base = { ...peak };
  const count = globalThis.grovePumps;
  const timer = setInterval(sample, 25);
  const start = performance.now();
  const results = await Promise.allSettled(destinations.map((to) => git("clone", "-q", "--bare", url, to)));
  const ms = Math.round(performance.now() - start);

  clearInterval(timer);
  sample();

  const calls = globalThis.grovePumps - count;

  for (const result of results) if (result.status === "rejected") throw result.reason;

  assert.equal(calls, 12, "each clone must exercise the selected pump three times");
  for (const to of destinations) {
    assert.equal(await git("-C", to, "rev-parse", "refs/heads/main"), head);
    await git("-C", to, "fsck", "--full", "--strict", "--no-progress");
    rmSync(to, { recursive: true });
  }

  const row = JSON.stringify({ mode, ms, base, peak, calls });

  appendFileSync("runs.jsonl", row + "\n");
  console.log("RESULT " + row);
}

async function experiment() {
  if (mode !== "seed") prepare();

  const { startGrove } = await import("./src/start.ts");
  const { createClient } = await import("rivetkit/client");
  const head = await git("-C", process.env.SOURCE, "rev-parse", "refs/heads/main");
  const grove = await startGrove(undefined, 0, "127.0.0.1");
  const client = createClient(grove.engine);

  try {
    if (mode === "seed") {
      const { token } = await client.namespace.getOrCreate(["pumped"]).create("big");

      writeFileSync("access", token, { mode: 0o600 });
    }

    const url = `http://x:${read("access")}@127.0.0.1:${grove.port}/pumped/big.git`;

    if (mode === "seed") await git("-C", process.env.SOURCE, "push", "-q", url, "refs/heads/main:refs/heads/main");
    else await measure(url, head);
  } finally {
    await client.dispose();
    await grove.close();
  }
}

function table() {
  const runs = read("runs.jsonl").trim().split("\n").map((line) => JSON.parse(line));
  const rounds = Number(process.argv[3]);

  assert.equal(runs.length, 4 * rounds);

  console.log("| Pump | Reuse | Peak ArrayBuffers, MiB | Peak RSS, MiB | Four clones, ms |");
  console.log("|---|---|---:|---:|---:|");
  for (const [name, rows] of Object.entries(Object.groupBy(runs, (row) => row.mode))) {
    const [pump, reuse] = name.split("-");
    const mib = (key) => rows.map(({ peak }) => (peak[key] / 2 ** 20).toFixed(1)).join(", ");

    assert.equal(rows.length, rounds);
    console.log(`| ${pump} | ${reuse === "reuse" ? "yes" : "no"} | ${mib("arrayBuffers")} | ${mib("rss")} | ${rows.map((r) => r.ms).join(", ")} |`);
  }
}

if (mode === "table") table();
else {
  try {
    await experiment();
    process.exit(0);
  } catch (error) {
    console.error(String(error.stderr || error.message).replace(/http\S+/g, "[url]").slice(-800));
    process.exit(1);
  }
}
