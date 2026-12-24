import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT, dir, onPath } from "./bench-scripts.js";

describe("benchmark scripts own what they remove and report what failed", () => {
  const failingPodman = () => {
    const bin = join(dir, "failing-podman");

    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "podman"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "podman"), 0o755);

    return onPath(bin);
  };

  it("perf.sh's memory mode records every instrumentation failure of a step and discards samples it could not take", () => {
    const step = spawnSync("bash", ["-c", '. scripts/perf.sh; W=$(mktemp -d); OUT=$W; C=x; GPID=1; HP=99999999; EPID=99999999; mem_step noop true >/dev/null 2>&1; cat "$W/failed_steps"; echo "samples $(wc -c < "$W/eng" | tr -d " ")"; rm -r "$W"'], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: failingPodman() },
    });

    assert.equal(step.stdout, [
      "grove's memory report (peak)", "noop: memory samples", "grove's memory report (peak)", "grove's memory report (now)", "grove's memory report (gc)",
      "the RSS of process 99999999", "the RSS of process 99999999", "the container's anon memory", "samples 0", "",
    ].join("\n"));
  });

  it("perf.sh's profile mode records every instrumentation failure of an operation, though the operation itself succeeded", () => {
    const script = `. scripts/perf.sh; W=$(mktemp -d); OUT=$W; C=x; PERF=0; sh -c "trap '' USR2; sleep 8" & gp=$!; sleep 0.2; profile_one clone "$1" "$gp" >/dev/null 2>&1; kill "$gp"; cat "$W/failed_steps"; rm -r "$W"`;

    const step = spawnSync("bash", ["-c", script, "x", join(dir, "src")], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: failingPodman() },
    });

    assert.equal(step.stdout, [
      "clone: the engine's process", "clone: thread CPU before", "clone: thread CPU after", "clone: no CPU profile was written", "clone: grove's log line", "",
    ].join("\n"));
  });

  it("a perf recording that ends with a failure is a failed step though it wrote data, and one stopped by its interrupt is not", () => {
    const bin = join(dir, "partial-perf");

    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "perf"), `#!/usr/bin/perl
if ($ARGV[0] eq "report") { print "grove  libnode.so\\n"; exit 0; }
my ($out) = map { $ARGV[$_ + 1] } grep { $ARGV[$_] eq "-o" } 0 .. $#ARGV;
open(my $f, ">", $out) or exit 9; print $f "partial"; close($f);
$SIG{INT} = sub { exit $ENV{FAKE_PERF_STATUS} };
sleep 1 while 1;
`);
    chmodSync(join(bin, "perf"), 0o755);

    const script = `. scripts/perf.sh; W=$(mktemp -d); OUT=$W; C=x; sh -c "trap '' USR2; sleep 8" & gp=$!; sleep 0.2; profile_one clone "$1" "$gp" >/dev/null 2>&1; kill "$gp"; grep perf "$W/failed_steps"; rm -r "$W"`;

    const recorded = (status: string) => spawnSync("bash", ["-c", script, "x", join(dir, "src")], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${failingPodman()}`, FAKE_PERF_STATUS: status },
    }).stdout;

    assert.deepEqual([recorded("1"), recorded("130"), recorded("0")], ["clone: perf record (exit 1)\n", "", ""]);
  });
});
