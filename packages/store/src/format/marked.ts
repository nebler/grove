import { inflateWalkBody } from "../storage.js";
import { GC_WALK_BYTES, READ_BATCH_IDS } from "../limits.js";
import type { Db } from "../db.js";
import { addon, walksOf, withHandle } from "./addon.js";
import type { ObjectType } from "./objects.js";
import { type NewWalk } from "./reached.js";
import { Answers, OBJECT_TYPE_CODE, packIds, unpackIds } from "./walk-wire.js";

export type Verdict = "live" | "dead";

export interface Stored {
  oid: string;
  type: ObjectType;
}

export interface Marking {
  objects(page: Stored[]): Verdict[];
  ids(oids: string[]): Verdict[];
  close(): void;
}

export type Mark = (d: Db) => Promise<Marking>;

export function closeAll(closes: (() => void)[]): void {
  let failed: { error: unknown } | undefined;

  for (const close of closes) {
    try {
      close();
    } catch (error) {
      failed ??= { error };
    }
  }

  if (failed) throw failed.error;
}

function verdictsOf(flags: Uint8Array, count: number): Verdict[] {
  if (flags.length !== count) throw new Error(`the walk gave ${flags.length} verdicts for ${count} objects`);

  return Array.from(flags, (flag) => {
    if (flag === 1) return "live";

    if (flag === 0) return "dead";

    throw new Error(`the walk gave a verdict of ${flag}`);
  });
}

export function rustMark(newWalk: NewWalk, counted?: (work: number) => void, maxBytes = GC_WALK_BYTES): Mark {
  return async (d) => {
    const walk = newWalk({ maxBytes }, packIds([]), "everything");

    return withHandle(() => walk.close(), async (keepOpen) => {
      for await (const page of d.refPages()) walk.tips(packIds(page.map((r) => r.oid)));

      const answers = new Answers(walk);

      for (let ask = walk.step(READ_BATCH_IDS); ask !== "done"; ask = walk.step(READ_BATCH_IDS)) {
        if (ask === "wait") throw new Error("the walk waits for an answer, though every id it handed out was answered");

        const ids = unpackIds(ask);
        const found = await d.lookUp(ids);
        const answered = new Set<string>();

        for (const s of found) {
          if (s.type !== "blob") continue;

          answers.blob(s.oid);
          answered.add(s.oid);
        }

        for await (const o of d.objects(found.filter((s) => s.type !== "blob"))) {
          const { oid, type, data } = inflateWalkBody(o);

          answers.body(oid, type, data);
          answered.add(oid);
        }

        for (const id of ids) if (!answered.has(id)) answers.missing(id);

        answers.flush();
      }

      keepOpen();

      return {
        objects: (page) => verdictsOf(walk.mark(Buffer.from(page.map((o) => `${o.oid}${OBJECT_TYPE_CODE[o.type]}`).join(""), "latin1")), page.length),
        ids: (oids) => verdictsOf(walk.reached(packIds(oids)), oids.length),
        close: () => closeAll([() => counted?.(walk.work()), () => walk.close()]),
      };
    });
  };
}

export const mark: Mark = rustMark(walksOf(addon));
