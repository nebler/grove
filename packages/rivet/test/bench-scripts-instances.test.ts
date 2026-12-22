import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { starting, lifecycle, removed } from "./bench-scripts.js";

describe("benchmark scripts own what they remove and report what failed", () => {
  it("bench.sh starting its own instances makes a new volume and a new container on it for each part, runs the part on the container's id, and removes both after it", async () => {
    const { calls, summary } = await starting("each-part");
    const part = (p: string, id: string) => [`volume inspect grove-bench-<id>-${p}`, `volume create --label grove-bench-run=<id> grove-bench-<id>-${p}`, `create on grove-bench-<id>-${p}`, `start ${id}`, `stop -t 30 ${id}`, `rm ${id}`, `volume rm grove-bench-<id>-${p}`];

    assert.deepEqual(lifecycle(calls), ["container exists grove-qs", ...part("sessions", "c0ffee000001"), ...part("forks", "c0ffee000002")]);
    assert.deepEqual(calls.filter((c) => /^(exec|logs) /.test(c) && / grove-qs( |$)/.test(c)), []);
    assert.deepEqual(calls.filter((c) => c.startsWith("create ")).map((c) => c.replace(/^create --cidfile \S+ (--label grove-bench-run=)[0-9]+ .*/, "$1<id>")), ["--label grove-bench-run=<id>", "--label grove-bench-run=<id>"]);
    assert.ok(calls.some((c) => c.startsWith("exec -w /w/packages/rivet c0ffee000002 npx tsx scripts/many.ts create forks-")), calls.join("\n"));
    assert.match(summary, /^Started on a fresh instance: container c0ffee000001 on volume grove-bench-[0-9]+-sessions, both created by this run for this part, answering [0-9]+ s after it was created\./m);
    assert.match(summary, /^Started on a fresh instance: container c0ffee000002 on volume grove-bench-[0-9]+-forks, both created by this run for this part, answering [0-9]+ s after it was created\./m);
  });

  it("a part that fails on an instance bench.sh started keeps that container's log in the results before the container is removed", async () => {
    const { calls, out } = await starting("keeps-log", { FAKE_CREATE_STATUS: "1" }, undefined, ["sessions"]);
    const order = calls.filter((c) => /^(logs|stop -t 30|rm) c0ffee000001$/.test(c)).slice(-3);

    assert.deepEqual({ order, log: readFileSync(join(out, "sessions-grove.log"), "utf8") }, {
      order: ["logs c0ffee000001", "stop -t 30 c0ffee000001", "rm c0ffee000001"],
      log: "grove: git on http://0.0.0.0:8787/<namespace>/<repo>.git\n",
    });
  });

  it("bench.sh starting its own instances refuses a container name that is taken or the main instance's, before it creates anything", async () => {
    const taken = await starting("taken", { FAKE_NAME_TAKEN: "1" });
    const main = await starting("main", { GROVE_CONTAINER: "grove" });

    assert.deepEqual([taken.status, lifecycle(taken.calls).filter((c) => !c.startsWith("container exists")), existsSync(taken.out)], [2, [], false]);
    assert.match(taken.stderr, /^a container named grove-qs exists; the run creates grove-qs anew for each part and touches no container it did not create: remove it, or name another$/m);
    assert.deepEqual([main.status, lifecycle(main.calls), existsSync(main.out)], [2, [], false]);
    assert.match(main.stderr, /^grove is the main instance; a benchmark runs on an instance of its own$/m);
  });

  it("a part whose volume exists, whose volume or container cannot be made, or whose container does not start is not run, the run fails, and only what the run made is removed", async () => {
    const cases: [string, Record<string, string>, RegExp, string[]][] = [
      ["volume-exists", { FAKE_VOLUME_EXISTS: "1" }, /a volume named grove-bench-[0-9]+-sessions exists; the run uses only volumes it creates/, []],
      ["volume-fails", { FAKE_VOLUME_CREATE_FAILS: "1" }, /could not create volume grove-bench-[0-9]+-sessions/, []],
      ["create-fails", { FAKE_CREATE_FAILS: "1" }, /grove did not start in a new container grove-qs on volume grove-bench-[0-9]+-sessions/, ["volume rm grove-bench-<id>-sessions"]],
      ["start-fails", { FAKE_START_FAILS: "1" }, /grove did not start in a new container grove-qs on volume grove-bench-[0-9]+-sessions/, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]],
      ["volume-made-then-fails", { FAKE_VOLUME_CREATE_FAILS_AFTER: "1" }, /could not create volume grove-bench-[0-9]+-sessions/, ["volume rm grove-bench-<id>-sessions"]],
      ["container-made-no-cidfile", { FAKE_CREATE_NO_CIDFILE: "1" }, /grove did not start in a new container grove-qs on volume grove-bench-[0-9]+-sessions/, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]],
    ];

    for (const [name, env, said, gone] of cases) {
      const { status, calls, summary } = await starting(name, env);

      assert.deepEqual([name, status, removed(calls), calls.filter((c) => c.includes("many.ts create"))], [name, 1, gone, []]);
      assert.match(summary, new RegExp(`^- sessions not run: ${said.source}.*; the run stops here$`, "m"), name);
      assert.doesNotMatch(summary, /Started on a fresh instance/, name);
    }
  });

  it("a container or volume carrying another run's label, or none, is never touched, though the run fails or is interrupted", async () => {
    const seeds = { FAKE_SEED_CTRS: "d00d00000001 grove-bench-run=1999\nd00d00000002 -", FAKE_SEED_VOLS: "grove-bench-1999-sessions grove-bench-run=1999\nold-data -" };
    const failed = await starting("seeded-failed", { ...seeds, FAKE_START_FAILS: "1" }, undefined, ["sessions"]);
    const interrupted = await starting("seeded-interrupted", { ...seeds, FAKE_SLOW: "part" }, /many\.ts create/, ["sessions"]);

    assert.deepEqual([failed.status, removed(failed.calls)], [1, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]]);
    assert.deepEqual([interrupted.status, removed(interrupted.calls)], [143, ["rm -f c0ffee000001", "volume rm grove-bench-<id>-sessions"]]);
  });

  it("a volume the run cannot remove is named with its command, and fails the run", async () => {
    const { status, summary } = await starting("volume-stays", { FAKE_VOLUME_RM_FAILS: "1" }, undefined, ["sessions"]);

    assert.equal(status, 1);
    assert.match(summary, /^- cleanup: could not remove volume (grove-bench-[0-9]+-sessions) of part sessions: podman volume rm \1$/m);
    assert.match(summary, /^- cleanup: could not remove volume (grove-bench-[0-9]+-sessions), which this run made: podman volume rm \1$/m);
  });
});
