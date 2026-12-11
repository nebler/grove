import { CHECK_BYTES, OFFER_RUN_BYTES, PARENT_ROW_BYTES, READ_BATCH_IDS } from "../limits.js";
import { type FoundForCheck, ROOT_COMMIT_PARENT, type Sized } from "../db.js";
import { LimitError } from "../errors.js";
import { chunks } from "../sql.js";
import { type Addon, type SpecialFile, addon, checksOf, closeAfterError, rustCall } from "./addon.js";
import type { ObjectType, WalkBodyType } from "./objects.js";
import { Answers, packIds, unpackIds, unpackParentPairs, unpackSpecialFiles } from "./walk-wire.js";

export interface Want {
  oid: string;
  type: ObjectType | null;
}

export type Checked = { ok: true; checked: string[]; parents: Iterable<[string, string][]>; oldReached: boolean } | { ok: false; reason: string };

export interface CheckStore {
  pushed(oid: string): { type: ObjectType; data?: Buffer } | undefined;
  charge(bytes: number): void;
  lookUp(oids: string[]): Promise<FoundForCheck[]>;
  bodies(items: Sized[]): AsyncIterable<{ oid: string; type: WalkBodyType; data: Buffer }>;
  verdicts(oids: string[]): Promise<Map<string, string | null>>;
  blob(oid: string): Promise<Buffer | null>;
  keep(oid: string, kind: SpecialFile, problem: string | null): Promise<void>;
}

export interface Checks {
  offer(oid: string, type: WalkBodyType, data: Buffer): boolean;
  check(store: CheckStore, root: Want, old: string | null): Promise<Checked>;
  forget(): void;
  close(): void;
}

export type NewChecks = () => Checks;

export type Check = InstanceType<Addon["CheckWalk"]>;

export type NewCheck = (limits: { maxBytes: number }) => Check;

class CoreCheckFailed extends Error {
  constructor(readonly error: Error) {
    super(error.message, { cause: error });
  }
}

function guarded(check: Check): Check {
  const call = <T>(f: () => T): T => {
    try {
      return rustCall(f);
    } catch (e) {
      throw new CoreCheckFailed(e instanceof Error ? e : new Error(String(e)));
    }
  };

  return {
    root: (id, mustBe) => call(() => check.root(id, mustBe)),
    step: (maxIds) => call(() => check.step(maxIds)),
    answer: (answers) => call(() => check.answer(answers)),
    offer: (bodies) => call(() => check.offer(bodies)),
    specials: () => call(() => check.specials()),
    kept: (id, kind, problem) => call(() => check.kept(id, kind, problem)),
    judge: (id, kind, blob) => call(() => check.judge(id, kind, blob)),
    refusal: () => call(() => check.refusal()),
    checked: () => call(() => check.checked()),
    parentCount: () => call(() => check.parentCount()),
    parents: (start, limit) => call(() => check.parents(start, limit)),
    reached: (ids) => call(() => check.reached(ids)),
    forget: () => call(() => check.forget()),
    work: () => call(() => check.work()),
    close: () => call(() => check.close()),
  };
}

interface SpecialVerdict {
  oid: string;
  kind: SpecialFile;
  problem: string | null;
}

function* parentPages(check: Check, count: number, isCurrent: () => boolean): Generator<[string, string][]> {
  for (let start = 0; start < count; start += READ_BATCH_IDS) {
    if (!isCurrent()) throw new Error("parent rows belong to an earlier check");

    yield unpackParentPairs(check.parents(start, READ_BATCH_IDS)).map(([oid, parent]): [string, string] => [oid, parent ?? ROOT_COMMIT_PARENT]);
  }
}

function answerPushedIds(store: CheckStore, answers: Answers, oids: string[], pendingLookup: string[]): void {
  for (const oid of oids) {
    const pushed = store.pushed(oid);

    if (!pushed) pendingLookup.push(oid);
    else if (pushed.type === "blob") answers.blob(oid);
    else if (!pushed.data) pendingLookup.push(oid);
    else {
      store.charge(pushed.data.length);
      answers.body(oid, pushed.type, pushed.data);
    }
  }

  answers.flush();
}

async function answerStoredIds(store: CheckStore, answers: Answers, oids: string[]): Promise<void> {
  for (const part of chunks(oids, READ_BATCH_IDS)) {
    const found = new Map((await store.lookUp(part)).map((object) => [object.oid, object]));
    const bodies: Sized[] = [];

    for (const oid of part) {
      const object = found.get(oid);

      if (!object) answers.missing(oid);
      else if (!object.quarantined) answers.whole(oid, object.type);
      else if (object.type === "blob") answers.blob(oid);
      else bodies.push(object);
    }

    const bodiesRead = new Set<string>();

    for await (const o of store.bodies(bodies)) {
      answers.body(o.oid, o.type, o.data);
      bodiesRead.add(o.oid);
    }

    for (const s of bodies) if (!bodiesRead.has(s.oid)) answers.missing(s.oid);

    answers.flush();
  }
}

async function answerSpecialFiles(check: Check, store: CheckStore, verdicts: SpecialVerdict[]): Promise<void> {
  const files = unpackSpecialFiles(check.specials());
  const saved = await store.verdicts([...new Set(files.map((f) => f.oid))]);
  let lastBlob: { oid: string; data: Buffer | null } | undefined;

  for (const f of files) {
    const verdict = saved.get(`${f.oid} ${f.kind}`);
    const id = packIds([f.oid]);

    if (verdict !== undefined) {
      check.kept(id, f.kind, verdict === null ? undefined : Buffer.from(verdict, "utf8"));
      continue;
    }

    if (lastBlob?.oid !== f.oid) lastBlob = { oid: f.oid, data: await store.blob(f.oid) };

    if (lastBlob.data === null) throw new Error(`${f.oid}: a special file's blob the check found is not stored`);

    verdicts.push({ oid: f.oid, kind: f.kind, problem: check.judge(id, f.kind, lastBlob.data) });
  }
}

async function checkRoot(check: Check, store: CheckStore, root: Want, old: string | null, isCurrent: () => boolean): Promise<Checked> {
  check.root(packIds([root.oid]), root.type ?? undefined);

  const answers = new Answers(check);
  const pendingLookup: string[] = [];
  const newVerdicts: SpecialVerdict[] = [];

  for (let ask = check.step(READ_BATCH_IDS); ask !== "settled"; ask = check.step(READ_BATCH_IDS)) {
    if (ask instanceof Uint8Array) answerPushedIds(store, answers, unpackIds(ask), pendingLookup);
    else if (ask === "wait") await answerStoredIds(store, answers, pendingLookup.splice(0));
    else await answerSpecialFiles(check, store, newVerdicts);
  }

  const refusal = check.refusal();

  let checked: Checked;

  if (refusal === null) {
    const count = check.parentCount();

    store.charge(count * PARENT_ROW_BYTES);
    checked = {
      ok: true,
      checked: unpackIds(check.checked()),
      parents: parentPages(check, count, isCurrent),
      oldReached: old === null || check.reached(packIds([old]))[0] === 1,
    };
  } else {
    checked = { ok: false, reason: refusal };
  }

  for (const { oid, kind, problem } of newVerdicts) await store.keep(oid, kind, problem);

  return checked;
}

const codeOf = (e: Error) => ("code" in e ? String(e.code) : "none");

export function rustChecks(newCheck: NewCheck, counted?: (work: number) => void, maxBytes = CHECK_BYTES): NewChecks {
  return () => {
    let check: Check | undefined;
    let offers: Answers | undefined;
    let takesOffers = true;
    let generation = Symbol();

    const closeCheck = () => {
      const c = check;

      check = undefined;
      offers = undefined;
      takesOffers = false;
      generation = Symbol();

      if (!c) return;

      try {
        counted?.(c.work());
      } finally {
        c.close();
      }
    };

    const offering = (give: (offers: Answers) => void): boolean => {
      if (!takesOffers) return false;

      const walk = (check ??= guarded(newCheck({ maxBytes })));

      offers ??= new Answers({ answer: (bodies) => walk.offer(bodies) }, OFFER_RUN_BYTES);

      try {
        give(offers);

        return true;
      } catch (e) {
        closeAfterError(closeCheck);

        if (e instanceof CoreCheckFailed && e.error instanceof LimitError) return false;

        throw e instanceof CoreCheckFailed ? e.error : e;
      }
    };

    return {
      offer: (oid, type, data) => offering((offers) => offers.body(oid, type, data)),
      async check(store, root, old) {
        const current = Symbol();

        offering((offers) => offers.flush());
        takesOffers = false;
        offers = undefined;
        generation = current;
        check ??= guarded(newCheck({ maxBytes }));

        try {
          return await checkRoot(check, store, root, old, () => generation === current);
        } catch (e) {
          if (e instanceof LimitError) {
            check.forget();

            return { ok: false, reason: e.message };
          }

          if (!(e instanceof CoreCheckFailed)) throw e;

          closeAfterError(closeCheck);

          return e.error instanceof LimitError ? { ok: false, reason: e.error.message } : { ok: false, reason: `the check could not finish (${codeOf(e.error)})` };
        }
      },
      forget: () => {
        generation = Symbol();
        offers = undefined;
        takesOffers = false;
        check?.forget();
      },
      close: closeCheck,
    };
  };
}

export const checks: NewChecks = rustChecks(checksOf(addon));
