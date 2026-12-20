import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { ROOT, dir, onPath, run } from "./bench-scripts.js";

describe("benchmark scripts own what they remove and report what failed", () => {
  describe("bench-page.sh", () => {
    const fresh = (anon: number, grove: number, engine: number) =>
      `Started on a fresh instance: grove-perf (c0ffee0123456789) restarted with its data emptied by a container sharing its volumes, answering 20 s after it was stopped. At the start: container anon ${anon} MiB, grove process RSS ${grove} MiB, engine process RSS ${engine} MiB.`;

    const peak = "container anon peak (100 ms samples of the cgroup's anon memory)";

    const SUMMARY = [
      "# grove benchmarks", "",
      "- date: 2026-12-01T10:00:00Z",
      "- grove: abc1234 in container grove-perf (podman) on 127.0.0.1:8793",
      "- grove's machine: 4 cpus aarch64, 7720 MiB, container limit 3072 MiB",
      "- client: Linux aarch64, git version 2.53.0",
      "- command: scripts/bench.sh git sessions forks cloudflare",
      "- room estimate: 992 MiB of disk for work trees, 340 MiB beside grove's data, grove's container allowed 1091 MiB, the machine 401 MiB more",
      "- source: express: /src/express, master at 43fca52d, 6186 commits, 32576 objects reachable, packs 10.80 MiB",
      "- source: workerd: /src/workerd.git, main at ca34b08b7, 13891 commits, 132563 objects reachable, packs 94.28 MiB",
      "", "## Status", "", "Every part ran and every figure is present.",
      "", "## git", "", fresh(120, 150, 40), "", "| metric | runs | grove | plain git | grove / git |", "|---|---|---|---|---|",
      `| 10 clones at once: ${peak} | 2 | 600 MiB | 21 MiB | 28.6x |`, "| 10 clones at once: total | 2 | 3885 ms | 2957.5 ms | 1.3x |",
      "| clone, after 45 s idle | 2 | 940.5 ms |  |  |", "| clone, awake | 5 | 697 ms | 636 ms | 1.1x |", "| fetch, one new commit | 5 | 125 ms | 56 ms | 2.2x |",
      "| fork (server's forkMs) | 5 | 87 ms |  |  |", "| ls-remote | 5 | 67 ms | 35 ms | 1.9x |", "| push, one small commit | 5 | 124 ms | 63 ms | 2.0x |",
      "| push, whole repository | 3 | 2421 ms | 955 ms | 2.5x |", `| push, whole repository: ${peak} | 3 | 439 MiB | 9 MiB | 48.8x |`,
      "", "## sessions", "", fresh(110, 140, 38), "", "| churn | measured |", "|---|---|",
      "| a session's small push, p50 / p99 | 245 / 390 ms |", "| container anon peak (100 ms samples) | 1203 MiB |",
      "", "## forks", "", fresh(115, 145, 39), "", "| forks | measured |", "|---|---|",
      "| forks, 8 at once, the client's start included | 300 of 300 in 11653 ms = 25 a second |", "| a fork's call, 8 at once: p50 / slowest | 267 / 681 ms |",
      "", "## cloudflare", "", fresh(130, 160, 45), "", "| metric | runs | grove | plain git | grove / git |", "|---|---|---|---|---|",
      "| clone, after 45 s idle | 1 | 7389 ms |  |  |", "| clone, awake | 3 | 6555 ms | 6486 ms | 1.0x |", "| push, whole repository | 1 | 17585 ms | 8724 ms | 2.0x |",
      `| push, whole repository: ${peak} | 1 | 900 MiB | 56 MiB | 16.1x |`, "| 5 s after a push: grove process RSS | 1 | 520 MiB |  |  |", "| 5 s after a push: engine process RSS | 1 | 300 MiB |  |  |",
      "",
    ].join("\n");

    const fill = (name: string, summary: string) => {
      const results = join(dir, `page-${name}`);

      mkdirSync(results, { recursive: true });
      writeFileSync(join(results, "summary.md"), summary);
      writeFileSync(join(results, "benchmarks.md"), readFileSync(join(ROOT, "docs", "benchmarks.md")));
      writeFileSync(join(results, "README.md"), readFileSync(join(ROOT, "README.md")));

      const once = () => spawnSync("bash", [join(ROOT, "scripts", "bench-page.sh"), results], {
        cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), PAGE_DOC: join(results, "benchmarks.md"), PAGE_README: join(results, "README.md") },
      });

      const filled = once();

      return { ...filled, doc: readFileSync(join(results, "benchmarks.md"), "utf8"), readme: readFileSync(join(results, "README.md"), "utf8"), again: once };
    };

    const between = (text: string, from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to));

    it("writes every cell of the page's table and the README's from summary.md, and names a measured peak above the room check's", () => {
      const { status, stderr, doc, readme } = fill("whole", SUMMARY);

      assert.equal(status, 0, stderr);
      assert.equal(between(doc, "| | grove |", "\n\n- Medians"), [
        "| | grove | plain git | Cloudflare Artifacts, published [cf] |",
        "|---|---|---|---|",
        "| workerd: push, whole repository | 17.6 s | 8.7 s | 27 s |",
        "| workerd: clone, awake | 6.6 s | 6.5 s | 8 s |",
        "| workerd: clone after 45 s idle | 7.4 s | no such state | |",
        "| workerd: container anon at the part's start | 130 MiB | | |",
        "| workerd: container anon peak during the push | 900 MiB | 56 MiB | 40 MB peak, of what is not published |",
        "| workerd: grove process RSS at the part's start / 5 s after the push | 160 MiB / 520 MiB | | |",
        "| workerd: engine process RSS at the part's start / 5 s after the push | 45 MiB / 300 MiB | | |",
        "| express: push, whole repository | 2421 ms | 955 ms | |",
        "| express: clone, awake / after 45 s idle | 697 ms / 940.5 ms | 636 ms | |",
        "| express: 10 clones at once | 3885 ms | 2957.5 ms | |",
        "| express: 10 clones at once, container anon peak | 600 MiB | 21 MiB | |",
        "| express: push of one small commit / fetch of it | 124 ms / 125 ms | 63 ms / 56 ms | |",
        "| express: ls-remote | 67 ms | 35 ms | |",
        "| express: fork, the server's own time | 87 ms | no equivalent | |",
        "| a session's small push, p50 / p99 | 245 / 390 ms | | |",
        "| forks a second, 8 at once / a fork's call, p50 | 25 / 267 ms | | |",
      ].join("\n"));
      assert.equal(between(readme, "| Operation |", "\n\nworkerd's figures"), [
        "| Operation | grove | Plain git |",
        "|---|---|---|",
        "| express: whole-repository push | 2.42 s | 0.95 s |",
        "| express: clone, awake / after 45 s idle | 0.70 s / 0.94 s | 0.64 s |",
        "| express: 10 clones at once | 3.88 s | 2.96 s |",
        "| workerd: push | 17.6 s | 8.7 s |",
        "| workerd: clone, awake / after 45 s idle | 6.6 s / 7.4 s | 6.5 s |",
        "| workerd: container anon peak during the push | 900 MiB | 56 MiB |",
        "| A session's small push, p50 | 245 ms | |",
        "| Forks a second, 8 at once | 25 | |",
      ].join("\n"));
      assert.match(readme, /grove at `abc1234`\. Each part started on a fresh instance\.\n/);
      assert.match(doc, /grove's memory is far above Cloudflare's published figure: its container anon peak during workerd's push was\n {2}900 MiB, and 5 s after the push grove's process held 520 MiB and the engine's 300 MiB; Cloudflare published a 40 MB\n/);
      assert.equal(stderr.split("\n").filter((l) => l.startsWith("note: ")).join("\n"), [
        `note: git's 10 clones at once: ${peak} was 600 MiB, above the room check's PEAK_EXPRESS=573 (scripts/bench-lib.sh)`,
        "note: sessions's container anon peak (100 ms samples) was 1203 MiB, above the room check's PEAK_SESSIONS=1091 (scripts/bench-lib.sh)",
      ].join("\n"));
    });

    it("leaves the rest of both files as they were, and a second fill changes nothing", () => {
      const { doc, readme, again } = fill("twice", SUMMARY);
      const original = readFileSync(join(ROOT, "docs", "benchmarks.md"), "utf8");
      const originalReadme = readFileSync(join(ROOT, "README.md"), "utf8");
      const outside = (text: string, from: string, to: string) => [text.slice(0, text.indexOf(from)), text.slice(text.indexOf(to))];

      assert.equal(again().status, 0);
      assert.deepEqual(outside(doc, "## The figures", "The server run, from a checkout"), outside(original, "## The figures", "The server run, from a checkout"));
      assert.deepEqual(outside(readme, "### Measurements", "### Try it"), outside(originalReadme, "### Measurements", "### Try it"));
      assert.equal(readFileSync(join(dir, "page-twice", "benchmarks.md"), "utf8"), doc);
      assert.equal(readFileSync(join(dir, "page-twice", "README.md"), "utf8"), readme);
    });

    it("a decimal peak, the median of an even count, is compared as a number: the comparison with Cloudflare is written and a peak just above the room check's is named", () => {
      const { status, stderr, doc } = fill("decimal", SUMMARY.replace("| 1 | 900 MiB | 56 MiB | 16.1x |", "| 2 | 1004.5 MiB | 56 MiB | 17.9x |"));

      assert.equal(status, 0, stderr);
      assert.match(doc, /grove's memory is far above Cloudflare's published figure: its container anon peak during workerd's push was\n {2}1004\.5 MiB,/);
      assert.match(stderr, /^note: cloudflare's push, whole repository: container anon peak \(100 ms samples of the cgroup's anon memory\) was 1004\.5 MiB, above the room check's PEAK_WORKERD=1004 \(scripts\/bench-lib\.sh\)$/m);
    });

    it("refuses a run that failed, and writes nothing", () => {
      const { status, stderr, doc, readme } = fill("failed", SUMMARY.replace("Every part ran and every figure is present.", "The run failed; its figures are partial:\n\n- forks failed (exit 1)"));

      assert.equal(status, 1);
      assert.match(stderr, /is of a run that failed or is partial; the page is filled only from a whole run/);
      assert.equal(doc, readFileSync(join(ROOT, "docs", "benchmarks.md"), "utf8"));
      assert.equal(readme, readFileSync(join(ROOT, "README.md"), "utf8"));
    });

    it("a summary that does not say how its parts started fills those cells as not recorded, says the parts shared an instance, and exits 1", () => {
      const { status, stderr, doc, readme } = fill("shared", SUMMARY.split("\n").filter((l) => !l.startsWith("Started on ")).join("\n"));

      assert.equal(status, 1);
      assert.match(stderr, /written as such: cloudflare: container anon at the start; cloudflare: engine process RSS at the start; cloudflare: grove process RSS at the start$/m);
      assert.match(doc, /^\| workerd: container anon at the part's start \| not recorded \| \| \|$/m);
      assert.match(doc, /^- How the parts started: not recorded in this summary/m);
      assert.match(readme, /The parts shared one grove instance in this run, so workerd's memory includes what the earlier parts left\./);
    });
  });

  describe("bench-artifacts.sh", () => {
    const fakes = () => join(dir, "art-fakes");

    before(() => {
      const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

      mkdirSync(fakes(), { recursive: true });
      writeFileSync(join(fakes(), "curl"), `#!/bin/sh
printf '%s\\n' "curl $*" >> "$FAKE_LOG"
case "$*" in *http_code*) ;; *) [ -z "$FAKE_PROBE_FAILS" ] || exit 7; echo "0.016 0.044 0.073"; exit 0 ;; esac
body=
while [ $# -gt 0 ]; do [ "$1" = -o ] && body=$2; shift; done
case "$(cat "$FAKE_LOG" | tail -1)" in
  *"-X DELETE"*)
    case "$FAKE_DELETE" in
      refuse) echo '{"success":false,"errors":[{"message":"delete refused"}]}' > "$body"; printf 200 ;;
      broken) echo 'gateway' > "$body"; printf 502 ;;
      *) echo '{"success":true,"result":{}}' > "$body"; printf 200 ;;
    esac ;;
  *"/tokens"*)
    if [ -n "$FAKE_TOKEN_REFUSED" ]; then echo '{"success":false,"result":{"plaintext":"repo-secret"}}' > "$body"; printf 403
    else echo '{"success":true,"result":{"plaintext":"repo-secret"}}' > "$body"; printf 200; fi ;;
  *) echo '{"success":true,"result":{"remote":"https://art.invalid/r.git"}}' > "$body"; printf 200 ;;
esac
`);
      writeFileSync(join(fakes(), "git"), `#!/bin/sh
case "$*" in
  commit*|*" commit "*) [ -z "$FAKE_COMMIT_FAILS" ] || exit 1 ;;
  *art.invalid*|*" origin"*|*"origin HEAD"*)
    printf '%s\\n' "git $*" >> "$FAKE_LOG"
    case "$*" in
      clone*) for last; do :; done; ${real} init -q "$last" ;;
      *" push -q origin HEAD:main") ${real} -C "$2" update-ref refs/remotes/origin/main HEAD; echo "$2" > "$FAKE_LOG.pushed" ;;
      *" fetch -q origin") ${real} -C "$2" fetch -q "$(cat "$FAKE_LOG.pushed")" HEAD:refs/remotes/origin/main ;;
    esac
    exit 0 ;;
esac
exec ${real} "$@"
`);
      chmodSync(join(fakes(), "curl"), 0o755);
      chmodSync(join(fakes(), "git"), 0o755);
      writeFileSync(join(dir, "cf-token"), "cf-secret\n");
    });

    const env = (out: string, more: Record<string, string> = {}) => ({
      PATH: onPath(fakes()), CF_ACCOUNT: "0", CF_TOKEN_FILE: join(dir, "cf-token"), PERF_REPO: join(dir, "src"), PERF_OUT: join(dir, out), ...more,
    });

    it("makes exactly the operations it plans, 87 by default, deletes included, and puts no token on a command line", async () => {
      const { status, calls } = await run("bench-artifacts.sh", [], env("art-out"));
      const notes = readFileSync(join(dir, "art-out", "notes.txt"), "utf8");

      assert.equal(status, 0);
      assert.equal(calls.length, 87);
      assert.match(notes, /87 operations planned/);
      assert.match(notes, /operations counted, the deletes reserved for every repository made included: 87/);
      assert.deepEqual(calls.filter((c) => c.includes("secret")), []);
      assert.equal((await run("bench-artifacts.sh", [], env("art-out-2", { MAX_OPS: "86" }))).calls.length, 0);
    });

    it("more slices than first-parent commits are refused by the plan, before any request, with --plan too", async () => {
      for (const args of [[], ["--plan"]]) {
        const { status, stderr, calls } = await run("bench-artifacts.sh", args, env(`art-slices-${args.length}`, { SLICES: "2", RUNS: "1", CONC: "1" }));

        assert.equal(status, 1);
        assert.deepEqual(calls, []);
        assert.match(stderr, /could not plan the operations: master has 1 first-parent commits, fewer than SLICES=2/);
      }
    });

    it("a clock that fails during a run is a missing timing and a failed run, never a blank figure", async () => {
      const perl = join(dir, "failing-perl");

      mkdirSync(perl, { recursive: true });
      writeFileSync(join(perl, "perl"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(perl, "perl"), 0o755);

      const out = env("art-clock", { RUNS: "1", BIG_RUNS: "1", CONC: "1", CONC_RUNS: "1" });
      const { status } = await run("bench-artifacts.sh", [], { ...out, PATH: `${perl}:${out.PATH}` }, undefined, join(dir, "bin", "bash-without-its-clock"));
      const runs = readFileSync(join(dir, "art-clock", "runs.tsv"), "utf8");

      assert.equal(status, 1);
      assert.doesNotMatch(runs, /\t\t/);
      assert.match(readFileSync(join(dir, "art-clock", "status.txt"), "utf8"), /^missing: artifacts push, whole repository, run 1 \(got ''\)$/m);
    });

    it("a network probe that fails is a failure, not a figure", async () => {
      const { status } = await run("bench-artifacts.sh", [], env("art-probe", { FAKE_PROBE_FAILS: "1" }));

      assert.equal(status, 1);
      assert.match(readFileSync(join(dir, "art-probe", "status.txt"), "utf8"), /^failed: network probe 1$/m);
    });

    it("a token call the API refuses fails the run, and nothing is pushed with that token", async () => {
      const { status, calls } = await run("bench-artifacts.sh", [], env("art-token", { FAKE_TOKEN_REFUSED: "1" }));

      assert.equal(status, 1);
      assert.deepEqual(calls.filter((c) => c.startsWith("git")), []);
      assert.match(readFileSync(join(dir, "art-token", "status.txt"), "utf8"), /^failed: create failed, run 1$/m);
    });

    it("a setup commit that fails records no small push or fetch timing, only failures", async () => {
      const { status } = await run("bench-artifacts.sh", [], env("art-commit", { FAKE_COMMIT_FAILS: "1" }));
      const runs = readFileSync(join(dir, "art-commit", "runs.tsv"), "utf8");

      assert.equal(status, 1);
      assert.doesNotMatch(runs, /\t(push, one small commit|fetch, one new commit)\t/);
      assert.match(runs, /\tcommit for a small push failed\t1\t/);
    });

    it("a delete the API refuses or answers with an HTTP error fails the run, and each repository left is listed with the command to delete it", async () => {
      for (const mode of ["refuse", "broken"]) {
        const { status, stderr } = await run("bench-artifacts.sh", [], env(`art-${mode}`, { FAKE_DELETE: mode }));
        const listed = stderr.match(/^ {2}curl -X DELETE .*\/repos\/[a-z]+-[0-9]+-[0-9]+$/gm) ?? [];

        assert.equal(status, 1, mode);
        assert.match(stderr, /could not delete 10 repositories on Cloudflare Artifacts; they cost money until deleted:/, mode);
        assert.equal(listed.length, 10, mode);
        assert.match(readFileSync(join(dir, `art-${mode}`, "status.txt"), "utf8"), /^failed: delete of express-[0-9]+-[0-9]+/m, mode);
      }
    });
  });
});
