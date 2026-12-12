import assert from "node:assert/strict";
import { it } from "node:test";
import { Admission, Repository } from "grove-store";
import { memorySql } from "grove-store/testing";
import { RivetError } from "rivetkit";
import { appActor } from "../src/app.js";

it("the app's read hands back a file of 10 MiB, its largest, as base64, and refuses as a limit a file whose base64 passes 14 MiB", async () => {
  const { actions } = appActor(new Admission(2 ** 30)).config;
  const db = memorySql();
  const repo = new Repository(db);

  assert.ok(actions);
  await repo.init({ defaultBranch: "main" });
  await repo.commit({ expect: "any", changes: { largest: Buffer.alloc(10 << 20, 1), over: Buffer.alloc(11 << 20, 2) }, message: "files" });

  const ctx = { db, key: ["app"], vars: { repo } };
  const { read } = actions;
  // SAFETY: the fake supplies every context field the app's read reads.
  const fake = ctx as typeof ctx & Parameters<typeof read>[0];
  const outcome = (path: string) => read(fake, "main", path).then((text) => text === Buffer.alloc(10 << 20, 1).toString("base64") ? "the file" : "other", (e: Error) => (RivetError.isRivetError(e) ? `${e.code}: ${e.message}` : String(e)));

  assert.deepEqual({ largest: await outcome("largest"), over: await outcome("over") }, {
    largest: "the file",
    over: "limit: the file comes to over 14 MiB as base64, the most one RivetKit action's result carries: ask for less",
  });
});
