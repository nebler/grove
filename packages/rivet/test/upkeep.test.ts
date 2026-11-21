import assert from "node:assert/strict";
import { it } from "node:test";
import { Repository } from "grove-store";
import { memorySql } from "grove-store/testing";
import { GC_SOON_MS, type UpkeepCtx, gcIfNeeded } from "../src/upkeep.js";

it("replaces the delayed GC alarm when the actor wakes and needs GC sooner", async () => {
  const repo = new Repository(memorySql());

  await repo.init({ defaultBranch: "main" });
  const { commit } = await repo.commit({ changes: { a: "a" }, message: "m" });

  await repo.updateRefs([{ name: "refs/heads/main", expect: commit, to: null }]);

  const alarms = new Map<string, { ms: number; action: string }>();
  let next = 0;

  const context = {
    state: { gcAt: 0 },
    schedule: {
      after: async (ms: number, action: string) => {
        const id = String(++next);

        alarms.set(id, { ms, action });

        return id;
      },
      list: async () => [...alarms].map(([id, { action }]) => ({ id, action })),
      cancel: async (id: string) => alarms.delete(id),
    },
    broadcast: () => {},
  } satisfies UpkeepCtx;

  await gcIfNeeded(context, repo, 600_000);
  await gcIfNeeded({ ...context, state: { ...context.state } }, repo, GC_SOON_MS);
  assert.deepEqual([...alarms], [["2", { ms: GC_SOON_MS, action: "gc" }]]);
});
