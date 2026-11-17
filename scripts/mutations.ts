// Removes each check guarantees.md names (§2's bounds, and the order they are charged in), one at a
// time, runs the test that names it, and puts the check back: each test must fail without its
// check. A Ctrl-C puts the check back too. Usage: npx tsx scripts/mutations.ts [row…]
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const STORE = new URL("../packages/store/", import.meta.url).pathname;

// [row, file, the check, what replaces it, test file, test name]
const MUTATIONS: [string, string, string, string, string, string][] = [
  ["body: plain", "src/git-http.ts", "const fit = Math.min(chunk.length, budget.left(\"body\"));\n\n      budget.charge(\"body\", fit);", "const fit = chunk.length;", "requests.test.ts", "a body is read only"],
  ["body: gunzipped", "src/git-http.ts", "budget.charge(\"body\", c.length);", "", "requests.test.ts", "a body is read only"],
  ["body: commit message", "src/commit.ts", "  charge(budget, c.message);\n", "", "budget.test.ts", "message and author count"],
  ["body: commit author", "src/commit.ts", "for (const s of c.author ? [c.author.name, c.author.email, c.author.name, c.author.email] : []) charge(budget, s);", "", "budget.test.ts", "message and author count"],
  ["body: commit contents", "src/commit.ts", "    if (content !== null) charge(budget, content);\n", "", "bounds.test.ts", "deeper than 2,048"],
  ["body: copy page", "src/copy.ts", "  budget.charge(\"body\", page.length);\n", "", "budget.test.ts", "a copy page is charged"],
  ["commands", "src/format/pktline.ts", "    budget.charge(\"commands\", Math.max(4, len));\n", "", "bounds.test.ts", "ref updates over its limit"],
  ["lines", "src/format/pktline.ts", "    budget.charge(\"lines\", 1);\n", "", "budget.test.ts", "empty pkt-lines"],
  ["strict commands", "src/git-http.ts", "    if (!m) throw new InputError", "    if (!m && false) throw new InputError", "budget.test.ts", "empty pkt-lines"],
  ["objects", "src/format/pack-read.ts", "  budget.charge(\"objects\", count);\n", "", "format.test.ts", "checks the limits before handing over"],
  ["inflate: entries", "src/format/pack-index.ts", "    budget.charge(\"inflate\", e.size);\n", "", "packs.test.ts", "40 honest entries"],
  ["inflate: delta results", "src/format/pack-index.ts", "    if (e.kind >= OFS_DELTA) budget.charge(\"inflate\", resultSize);\n", "", "budget.test.ts", "delta results are charged"],
  ["per-entry size", "src/format/pack-index.ts", "if (!Number.isSafeInteger(e.size) || e.size > limits.maxObjectBytes) throw", "if (false) throw", "format.test.ts", "header over the per-file limit"],
  ["held bases", "src/format/pack-read.ts", "if (this.#total.bytes > HELD_BYTES) throw", "if (false) throw", "packs.test.ts", "9 delta bases"],
  ["held once", "src/format/pack-read.ts", "    if (this.#held.has(key)) return;\n", "", "budget.test.ts", "held once as a delta base"],
  ["inflate+read: one object (thin bases)", "src/storage.ts", "  budget.charge(\"read\", r.stored);\n  budget.charge(\"inflate\", r.size);\n", "", "budget.test.ts", "thin-pack bases"],
  ["inflate: a run (walk)", "src/reads.ts", "      if (inflates) budget.charge(\"inflate\", i.size);\n", "", "bounds.test.ts", "a walk charges each object"],
  ["read: a run (pack)", "src/reads.ts", "      budget.charge(\"read\", i.stored);\n", "", "budget.test.ts", "fetch's pack is charged"],
  ["read: deltas", "src/reads.ts", "  for (const i of items) budget.charge(\"read\", i.stored);\n", "", "budget.test.ts", "fetch's pack is charged"],
  ["special", "src/connected.ts", "          budget.charge(\"special\", (await objectSize(d, oid)) ?? 0);\n", "", "bounds.test.ts", "at most 64 MiB of special files"],
  ["reach", "src/negotiation.ts", "!budget.take(\"reach\", s.size)", "false", "requests.test.ts", "looked for in at most REACH_BYTES"],
  ["entries: diff (a tree visited again)", "src/trees.ts", "      budget.charge(\"entries\", seen.size);\n", "", "requests.test.ts", "a diff of a tree naming one subtree twice"],
  ["entries: each tree entry parsed", "src/files.ts", "    budget.charge(\"entries\", 1);\n    yield e;", "    yield e;", "budget.test.ts", "charged as they are parsed"],
  ["entries: charged before the parse, not after it", "src/files.ts", "  for (const e of rawEntries(t.data)) {\n    budget.charge(\"entries\", 1);\n    yield e;\n  }", "  const all = [...rawEntries(t.data)];\n\n  budget.charge(\"entries\", all.length);\n  yield* all;", "budget.test.ts", "charged as they are parsed"],
  ["refs", "src/storage.ts", "    budget.charge(\"refs\", rows.length);\n", "", "budget.test.ts", "refs are read a page at a time"],
  ["refs: none read for no haves", "src/negotiation.ts", "  if (!left.size) return left;\n", "", "budget.test.ts", "refs are read a page at a time"],
  ["commands: a call's moves", "src/repository.ts", "    chargeMoves(moves, budget);\n", "", "budget.test.ts", "updateRefs charges every move"],
  ["want: one lookup", "src/negotiation.ts", "  if (absent !== undefined) return absent;\n", "", "requests.test.ts", "one lookup"],
  ["want: pinned only if no ref moved", "src/pins.ts", "      if ((await getMeta(tx, \"refsVersion\")) !== version) return null;\n", "", "requests.test.ts", "looks again"],
  ["object size: commit", "src/commit.ts", "  if (body.length > max) throw", "  if (false) throw", "writes.test.ts", "40 MiB message"],
  ["object size: tree", "src/trees.ts", "  if (tree.length > max) throw", "  if (false) throw", "writes.test.ts", "grows to the per-file limit"],
  ["reads: again after a gc", "src/files.ts", "      if (!(e instanceof MissingObject) || (await generation(d)) === before) throw e;", "      throw e;", "reads.test.ts", "reads again"],
  ["push mark: each push", "src/receive.ts", "      await setMeta(d, \"pushStarted\", String(Date.now()));\n", "      if (this.#count === 1) await setMeta(d, \"pushStarted\", String(Date.now()));\n", "writes.test.ts", "writes its mark before"],
  [".gitattributes lines", "src/format/gitmodules.ts", "if (stop - start >= ATTR_LINE) return", "if (false) return", "bounds.test.ts", "bounded as git"],
  ["entries: log", "src/history.ts", "    budget.charge(\"entries\", 1);\n", "", "budget.test.ts", "a log's walk"],
  ["depth: file reads", "src/files.ts", "  checkDepth(path);\n\n  for (const part", "  for (const part", "budget.test.ts", "a log's walk"],
  ["depth: commit", "src/commit.ts", "    checkDepth(path);\n", "", "bounds.test.ts", "deeper than 2,048"],
  ["first 256 haves", "src/negotiation.ts", ".slice(0, MAX_HAVES)", "", "requests.test.ts", "first 256 distinct haves"],
  ["include-tag chains", "src/select.ts", "depth < MAX_PEEL; depth++", "depth < 1; depth++", "budget.test.ts", "include-tag sends a tag of a tag"],
  ["verdicts kept", "src/commit.ts", "  await needGc(tx);\n\n  return { refused:", "  throw new InputError(`x`);\n\n  return { refused:", "writes.test.ts", "a refused commit keeps"],
  ["settle caught", "src/receive.ts", "      } catch (e) {\n        // The push's own", "      } catch (e) {\n        throw e;\n        // The push's own", "writes.test.ts", "settling its mark fails"],
  ["gc pages", "src/gc.ts", "WHERE oid > ? ORDER BY oid LIMIT ?`, after, MOVE_ROWS)", "WHERE oid > ? ORDER BY oid`, after)", "budget.test.ts", "gc's marking pages"],
  ["delete then write", "src/commit.ts", "if (a && p.written) {", "if (a && p.written && a.written) {", "writes.test.ts", "deletes a path and writes under it"],
  ["migration", "src/storage.ts", "await d.execute(\"ALTER TABLE exports DROP COLUMN roots\");", "{}", "writes.test.ts", "lost a column"],
  ["ref name length", "src/refs.ts", "  if (Buffer.byteLength(name) > MAX_REF_NAME) return false;\n", "", "bounds.test.ts", "over 4,096 bytes"],
  ["date digits", "src/format/fsck.ts", "when[1].length > 19 || ", "", "bounds.test.ts", "16 million digits"],
];

const only = process.argv.slice(2);
const unproven: string[] = [];

// The file a check is out of, and its source: put back on Ctrl-C as well as after its test.
let mutated: { path: string; source: string } | null = null;

// The test running, in its own process group.
let running = 0;

const restore = () => {
  if (mutated) writeFileSync(mutated.path, mutated.source);

  mutated = null;
};

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    restore();

    if (running) process.kill(-running, "SIGKILL");

    process.exit(130);
  });
}

// A test still running after this has lost its bound (a diff of 2^30 paths): it fails.
const TEST_MS = 120_000;

/** Runs one test file's tests named `name`: true if one failed, or it ran past TEST_MS. */
function fails(file: string, name: string): Promise<boolean> {
  // Its own process group, so a hung test's processes all go with it.
  const child = spawn("npx", ["tsx", "--test", `--test-name-pattern=${name}`, `${STORE}test/${file}`], { stdio: ["ignore", "pipe", "ignore"], detached: true });
  let out = "";
  let hung = false;

  running = child.pid ?? 0;

  const timer = setTimeout(() => {
    hung = true;
    process.kill(-running, "SIGKILL");
  }, TEST_MS);

  child.stdout.on("data", (c: Buffer) => void (out += c.toString()));

  return new Promise((resolve) => child.on("close", () => {
    clearTimeout(timer);
    running = 0;
    resolve(hung || /^ℹ fail [1-9]/m.test(out));
  }));
}

for (const [row, file, check, without, test, name] of MUTATIONS) {
  if (only.length && !only.some((o) => row.includes(o))) continue;

  const path = STORE + file;
  const source = readFileSync(path, "utf8");

  if (source.split(check).length !== 2) {
    console.log(`??    ${row}: the check isn't in ${file} once`);
    unproven.push(row);
    continue;
  }

  mutated = { path, source };
  writeFileSync(path, source.replace(check, without));

  try {
    const failed = await fails(test, name);

    console.log(`${failed ? "ok   " : "FAIL "} ${row}: ${failed ? "its test fails without it" : "its test passes without it"}`);

    if (!failed) unproven.push(row);
  } finally {
    restore();
  }
}

console.log(unproven.length ? `not proven: ${unproven.join(", ")}` : "every check's test fails without it");

process.exitCode = unproven.length ? 1 : 0;
