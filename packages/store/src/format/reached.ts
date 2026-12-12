import { walkBody } from "../storage.js";
import { REACH_AHEAD_BYTES, REACH_AHEAD_IDS, REACH_AHEAD_TRIES, READ_BATCH_IDS, WALK_BYTES } from "../limits.js";
import type { Db, Sized, WalkBody } from "../db.js";
import { Allowance, KeptMap } from "../kept.js";
import { type Addon, addon, withHandle, walksOf } from "./addon.js";
import { type WalkBodyType, isOid } from "./objects.js";
import { Answers, packIds, unpackIds } from "./walk-wire.js";

export type Reached = (d: Db, targets: string[]) => Promise<Set<string>>;

type BindingWalk = InstanceType<Addon["ReachWalk"]>;

export type Walk = { [Method in keyof BindingWalk]: BindingWalk[Method] };

export type NewWalk = (limits: { maxBytes: number }, targets: Uint8Array, scope?: "history" | "everything") => Walk;

interface ReadAhead {
  type: WalkBodyType;
  stored: number;
  data: Buffer;
}

class Ahead {
  readonly #d: Db;
  readonly #room = new Allowance(REACH_AHEAD_BYTES, `over ${REACH_AHEAD_BYTES} bytes of commits and tags read ahead of a walk`);
  readonly #held = new KeptMap<string, ReadAhead>(this.#room, (_, held) => held.data.length);
  #window = REACH_AHEAD_IDS;
  #emptyInARow = 0;

  constructor(d: Db) {
    this.#d = d;
  }

  async look(ids: string[]): Promise<Sized[]> {
    const unseen = ids.filter((id) => !this.#held.has(id));
    const fresh = new Map((unseen.length ? await this.#read(ids, unseen) : []).map((s) => [s.oid, s]));

    return ids.flatMap((oid): Sized[] => {
      const held = this.#held.get(oid);

      const sized = held ? { oid, type: held.type, size: held.data.length, stored: held.stored } : fresh.get(oid);

      return sized ? [sized] : [];
    });
  }

  holds(oid: string): boolean {
    return this.#held.has(oid);
  }

  taken(oid: string): WalkBody | undefined {
    const held = this.#held.get(oid);

    this.#held.evict(oid);

    return held && { oid, type: held.type, data: held.data };
  }

  async #nearest(ids: string[]): Promise<Set<string>> {
    if (this.#emptyInARow === REACH_AHEAD_TRIES || ids.length >= this.#window) return new Set();

    const asked = new Set(ids);
    const near = (await this.#d.nearestAncestors(ids, this.#window)).filter((id) => isOid(id) && !asked.has(id) && !this.#held.has(id));

    this.#emptyInARow = near.length ? 0 : this.#emptyInARow + 1;
    this.#window = Math.min(2 * this.#window, READ_BATCH_IDS);

    return new Set(near);
  }

  async #read(ids: string[], unseen: string[]): Promise<Sized[]> {
    const near = await this.#nearest(ids);
    const found = await this.#d.lookUpCommitsAndTags([...unseen, ...near]);
    const asked = found.filter((s) => !near.has(s.oid));
    const ahead = new Map<string, Sized>();
    let room = Math.min(this.#room.left(), this.#d.meter.left("reach") - asked.reduce((n, s) => n + s.size, 0));

    for (const s of found) {
      if (!near.has(s.oid) || s.size > room || !this.#d.meter.take("reach", s.size)) continue;

      room -= s.size;
      ahead.set(s.oid, s);
    }

    for await (const o of this.#d.bodies([...ahead.values()])) {
      const { oid, type, data } = walkBody(o);

      this.#held.tryAdd(oid, { type, stored: ahead.get(oid)?.stored ?? 0, data });
    }

    return asked;
  }
}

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
      const ahead = new Ahead(d);

      for (let ask = walk.step(READ_BATCH_IDS); ask !== "done"; ask = walk.step(READ_BATCH_IDS)) {
        if (ask === "wait") throw new Error("the walk waits for an answer, though every id it handed out was answered");

        const ids = unpackIds(ask);
        const found = await ahead.look(ids);
        const firstOverBudget = found.findIndex((object) => !ahead.holds(object.oid) && !d.meter.take("reach", object.size));
        const affordable = firstOverBudget === -1 ? found : found.slice(0, firstOverBudget);
        const answered = new Set<string>();
        const unread: Sized[] = [];

        for (const s of affordable) {
          const held = ahead.taken(s.oid);

          if (!held) {
            unread.push(s);
            continue;
          }

          answers.body(held.oid, held.type, held.data);
          answered.add(held.oid);
        }

        for await (const o of d.bodies(unread)) {
          const { oid, type, data } = walkBody(o);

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
