import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { it } from "node:test";
import { BIG_BYTES, crashRepo, git, gitCommit, gitRepo, interrupted, recoveredPacks, restart, verifiedClone } from "./workspace-engine.js";

const BIG = randomBytes(BIG_BYTES);

async function interruptedCollection(target: "deleteEntriesAt" | "packsGoing", name: string) {
  const src = await gitRepo(name);
  const tip = await gitCommit(src, { keep: "keep\n" }, "keep");

  await git(src, "checkout", "-qb", "discard");
  await gitCommit(src, { drop: BIG.subarray(0, 64 << 10) }, "discard");
  await restart(target);

  const { repo, remote } = await crashRepo(name);

  await git(src, "-c", "pack.window=0", "push", "-q", remote(), "main", "discard");
  await git(src, "push", "-q", remote(), ":refs/heads/discard");
  await interrupted(repo().gc(), "watchPacks");

  const { refs } = await repo().info();
  const packs = await recoveredPacks();
  const { objects } = await repo().info();

  assert.deepEqual({ refs, objects, clone: await verifiedClone(remote(), name + "-clone") }, {
    refs: { "refs/heads/main": tip }, objects: 3, clone: { tip, fsck: "" },
  });

  return packs;
}

it("a SIGKILL while gc deletes dead pack entries leaves the old index intact and wake-time gc reclaims only the discarded branch", { timeout: 120_000 }, async () => {
  assert.deepEqual(await interruptedCollection("deleteEntriesAt", "collect"), [
    { gc: [{ due: 1 }], packs: [["live", 6]], hidden: 3 },
    { gc: [{ due: 0 }], packs: [["live", 3]], hidden: 0 },
  ]);
});

it("a SIGKILL while repacking rolls back the pack swap and wake-time gc leaves one complete live pack", { timeout: 120_000 }, async () => {
  assert.deepEqual(await interruptedCollection("packsGoing", "repack"), [
    { gc: [{ due: 1 }], packs: [["live", 3], ["quarantine", 3]], hidden: 0 },
    { gc: [{ due: 0 }], packs: [["live", 3]], hidden: 0 },
  ]);
});
