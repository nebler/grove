// Which of some ids the refs reach, through commits and tags: the walk a fetch makes for its haves
// (`commonCommits`) and its wants (`unreachable`) in select.ts, driven over the Rust core's
// `walk::Reach` through `addon.ts`.
import { READ_BATCH_IDS, WALK_BYTES } from "../limits.js";
import type { Db } from "../db.js";
import { type Addon, addon, withHandle, walksOf } from "./addon.js";
import { Answers, packIds, unpackIds } from "./walk-wire.js";
import { decompress } from "./zlib.js";

/** Which of `targets` the refs reach. */
export type Reached = (d: Db, targets: string[]) => Promise<Set<string>>;

/**
 * The most memory the walk of one fetch may hold of its own: its ids met, its levels and its
 * scratch space. How many ids that is depends on the history's shape (measured with the addon):
 * 2.51 million for a line of commits, 1.27 million where each commit names 8 parents, 1.02
 * million where the ids all come as refs. A walk past it is refused as a limit, as the meter
 * refuses a request past its own.
 */

type BindingWalk = InstanceType<Addon["ReachWalk"]>;

export type Walk = { [Method in keyof BindingWalk]: BindingWalk[Method] };

/** A walk over history (a fetch's, here) or over everything (gc's, in marked.ts). */
export type NewWalk = (limits: { maxBytes: number }, targets: Uint8Array, scope?: "history" | "everything") => Walk;

/** Stops reading commits and tags when the reach allowance runs out. */
export function rustReached(newWalk: NewWalk, counted?: (work: number) => void, maxBytes = WALK_BYTES): Reached {
  return async (d, targets) => {
    if (!targets.length) return new Set();

    const walk = newWalk({ maxBytes }, packIds(targets));
    const close = () => walk.close();

    return withHandle(close, async () => {
      for await (const page of d.refPages()) {
        if (walk.tips(packIds(page.map((r) => r.oid)))) break;
      }

      // One per walk: its buffer, which grows to what a step's records need up to RUN_BYTES, is
      // used again by every step.
      const answers = new Answers(walk);

      for (let ask = walk.step(READ_BATCH_IDS); ask !== "done"; ask = walk.step(READ_BATCH_IDS)) {
        // Every id handed out is answered before the next step, so the walk never waits.
        if (ask === "wait") throw new Error("the walk waits for an answer, though every id it handed out was answered");

        const ids = unpackIds(ask);
        const found = await d.lookUpCommitsAndTags(ids);
        const i = found.findIndex((s) => !d.meter.take("reach", s.size));
        const answered = new Set<string>();

        for await (const o of d.objects(i >= 0 ? found.slice(0, i) : found)) {
          answers.body(o.oid, o.type, decompress(o.z, o.size));
          answered.add(o.oid);
        }

        const at = found[i];

        if (at) answers.spent(at.oid);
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
