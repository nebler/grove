import assert from "node:assert/strict";
import { it } from "node:test";
import { clientOf, interrupted, restart, twoCommits, workspace } from "./workspace-engine.js";

it("a SIGKILL after the first ref write of a rewind leaves only the original branch on disk", { timeout: 120_000 }, async () => {
  await restart("refs/heads/saved");

  const { name, client } = workspace();
  const [a = "", b = ""] = await twoCommits(client);

  await interrupted(client.rewind("main", { expect: b, to: a, keepAs: "saved" }));

  const recovered = clientOf(name);

  assert.deepEqual({ branches: await recovered.branches(), file: await recovered.read("main", "a.txt") }, {
    branches: [{ name: "main", ref: "refs/heads/main", oid: b }], file: Buffer.from("A\n"),
  });
});

it("a SIGKILL after writing a commit's ref rolls back the new branch and leaves main readable", { timeout: 120_000 }, async () => {
  await restart("refs/heads/draft");

  const { name, client } = workspace();
  const [, b] = await twoCommits(client);

  await interrupted(client.commit({ branch: "draft", expect: null, message: "draft", changes: { draft: "unfinished" }, bytes: {} }));

  const recovered = clientOf(name);

  assert.deepEqual({ branches: await recovered.branches(), file: await recovered.read("main", "a.txt") }, {
    branches: [{ name: "main", ref: "refs/heads/main", oid: b }], file: Buffer.from("A\n"),
  });
});
