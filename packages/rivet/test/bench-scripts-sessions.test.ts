import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { dir, runs, onPath, run } from "./bench-scripts.js";

describe("benchmark scripts own what they remove and report what failed", () => {
  const churn = (env: Record<string, string> = {}) => run("sessions.sh", ["churn"], {
    PATH: onPath(join(dir, "logged-sleep")), SESSIONS: "1", COMMITS: "1", IDLE: "60", SESS_OUT: join(dir, `sess-${runs + 1}`), ...env,
  }, /^sleep 60$/m);

  it("sessions.sh stopped by TERM after it made a repository deletes that repository, leaves the server empty, and passes no token to the container's command line", async () => {
    const { status, calls, left } = await churn();

    assert.equal(status, 143);
    assert.deepEqual(calls.filter((c) => c.startsWith("deleting")), ["deleting r0"]);
    assert.deepEqual(left, []);
    assert.deepEqual(calls.filter((c) => c.includes("secret-token")), []);
  });

  it("a repository made whose reply was lost is found by listing the run's own namespace and deleted", async () => {
    const { status, calls, left } = await churn({ FAKE_LOST: "r5" });

    assert.equal(status, 143);
    assert.deepEqual(calls.filter((c) => c.startsWith("deleting")), ["deleting r0", "deleting r5"]);
    assert.deepEqual(left, []);
  });

  it("a delete the server refuses, or a delete call that fails, keeps the repository recorded, names it at the end and fails the run", async () => {
    for (const env of [{ FAKE_REFUSE: "r0" }, { FAKE_DOWN: "1" }]) {
      const { status, stderr, left } = await churn(env);

      assert.equal(status, 143);
      assert.match(stderr, /could not delete 1 repositories this run made: churn-[0-9]+\/r0\n/);
      assert.deepEqual(left, ["r0"]);
    }
  });

  it("sessions.sh run to its end reports an empty memory sample as a missing figure and exits 1", async () => {
    const out = join(dir, "sess-full");
    const { status, left } = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "0", SESS_OUT: out, FAKE_NO_SAMPLES: "1" });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "status.txt"), "utf8"), /^missing: container anon peak \(100 ms samples\)$/m);
    assert.deepEqual(left, []);
  });
});
