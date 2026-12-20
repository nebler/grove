import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { BIG_BYTES, crashRepo, engineRunning, git, gitCommit, gitLine, gitRepo, grove, interruptedPush, recoveredPacks, restart, verifiedClone } from "./workspace-engine.js";

const BIG = randomBytes(BIG_BYTES);

it("a SIGKILL during a streamed push leaves a quarantined batch that wake-time gc collects before git retries", { timeout: 120_000 }, async () => {
  const src = await gitRepo("interrupted-push");

  await git(src, "config", "core.compression", "0");

  const tip = await gitCommit(src, { "big.bin": BIG.subarray(0, 9 << 20) }, "push");

  await restart("chunks");

  const { token, id } = await grove().namespace.getOrCreate(["recovery"]).create("push");
  const remote = () => `http://x:${token}@127.0.0.1:${engineRunning().port}/recovery/push.git`;

  await interruptedPush(src, remote(), ["main"], "recovery");

  const repo = grove().repo.get(["recovery", id]);
  const { refs, objects } = await repo.info();
  const recovery = await Promise.race([engineRunning().recovery, setTimeout(15_000, "no cleanup", { ref: false })]);

  assert.deepEqual({ refs, objects, recovery }, { refs: {}, objects: 0, recovery: [
    { gc: [{ due: 1 }], packs: ["quarantine"], chunks: 32 },
    { gc: [{ due: 0 }], packs: [], chunks: 0 },
  ] });
  await git(src, "push", "-q", remote(), "main");
  assert.equal(await gitLine(src, "ls-remote", remote(), "refs/heads/main"), tip + "\trefs/heads/main");
});

it("a SIGKILL after making a large push's pack live rolls back both refs and wake-time gc clears the pack before a retry", { timeout: 120_000 }, async () => {
  const src = await gitRepo("publishing");
  const files = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`f${i}`, `${i}\n`]));
  const tip = await gitCommit(src, files, "publish");

  await restart("packLive");

  const { repo, remote } = await crashRepo("publish");
  const refsToPush = ["main", "main:refs/heads/copy"];

  await interruptedPush(src, remote(), refsToPush, "watchPacks");

  const { refs, objects } = await repo().info();

  assert.deepEqual({ refs, objects, packs: await recoveredPacks() }, { refs: {}, objects: 0, packs: [
    { gc: [{ due: 1 }], packs: [["quarantine", 2003]], hidden: 0 },
    { gc: [{ due: 0 }], packs: [], hidden: 0 },
  ] });
  await git(src, "push", "-q", remote(), ...refsToPush);
  assert.deepEqual({ refs: (await repo().info()).refs, clone: await verifiedClone(remote(), "publish-clone") }, {
    refs: { "refs/heads/main": tip, "refs/heads/copy": tip }, clone: { tip, fsck: "" },
  });
});
