import { inflateWalkBody } from "../storage.js";
import { READ_BATCH_IDS, WALK_BYTES } from "../limits.js";
import type { Db } from "../db.js";
import { type Addon, addon, withHandle, walksOf } from "./addon.js";
import { Answers, packIds, unpackIds } from "./walk-wire.js";

export type Reached = (d: Db, targets: string[]) => Promise<Set<string>>;

type BindingWalk = InstanceType<Addon["ReachWalk"]>;

export type Walk = { [Method in keyof BindingWalk]: BindingWalk[Method] };

export type NewWalk = (limits: { maxBytes: number }, targets: Uint8Array, scope?: "history" | "everything") => Walk;

export function rustReached(newWalk: NewWalk, counted?: (work: number) => void, maxBytes = WALK_BYTES): Reached {
  return async (d, targets) => {
    if (!targets.length) return new Set();

    const walk = newWalk({ maxBytes }, packIds(targets));
    const close = () => walk.close();

    return withHandle(close, async () => {
      for await (const page of d.refPages()) {
        if (walk.tips(packIds(page.map((r) => r.oid)))) break;
      }

      const answers = new Answers(walk);

      for (let ask = walk.step(READ_BATCH_IDS); ask !== "done"; ask = walk.step(READ_BATCH_IDS)) {
        if (ask === "wait") throw new Error("the walk waits for an answer, though every id it handed out was answered");

        const ids = unpackIds(ask);
        const found = await d.lookUpCommitsAndTags(ids);
        const firstOverBudget = found.findIndex((object) => !d.meter.take("reach", object.size));
        const affordable = firstOverBudget === -1 ? found : found.slice(0, firstOverBudget);
        const answered = new Set<string>();

        for await (const o of d.objects(affordable)) {
          const { oid, type, data } = inflateWalkBody(o);

          answers.body(oid, type, data);
          answered.add(oid);
        }

        const overBudget = firstOverBudget === -1 ? undefined : found[firstOverBudget];

        if (overBudget) answers.spent(overBudget.oid);
        else for (const id of ids) if (!answered.has(id)) answers.missing(id);

        answers.flush();
      }

      const flags = walk.reached(packIds(targets));

      counted?.(walk.work());

      return new Set(targets.filter((_, k) => flags[k] === 1));
    });
  };
}

export const reached: Reached = rustReached(walksOf(addon));
