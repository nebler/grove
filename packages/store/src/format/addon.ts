import { NO_LIMIT_OBJECTS } from "../limits.js";
import { AddonLoadError, InputError, LimitError } from "../errors.js";
import type { NewCheck } from "./checked.js";
import type { ObjectType } from "./objects.js";
import type { NewWalk } from "./reached.js";
import type { NewSelect } from "./selected.js";
import { unpackIds } from "./walk-wire.js";

export type Addon = typeof import("grove-format-napi");

export type SpecialFile = "gitmodules" | "gitattributes";

async function loaded(): Promise<Addon> {
  try {
    return await import("grove-format-napi");
  } catch (e) {
    throw new AddonLoadError("the Node addon did not load: build it with scripts/build-addon.sh", { cause: e });
  }
}

export const addon: Addon = await loaded();

export const bytesLimit = (n: number) => Math.min(Math.floor(n), addon.MAX_SIZE);

export const objectsLimit = (n: number) => Math.min(Math.floor(n), NO_LIMIT_OBJECTS);

export function translated(error: Error): Error {
  if (!("code" in error) || !("blame" in error)) return error;

  const code = String(error.code);

  if (error.blame === "limit") return Object.assign(new LimitError(error.message, { cause: error }), { code });

  if (error.blame === "input") return Object.assign(new InputError(error.message, { cause: error }), { code });

  return error;
}

export function rustCall<T>(call: () => T): T {
  try {
    return call();
  } catch (e) {
    throw translated(e instanceof Error ? e : new Error(String(e)));
  }
}

export const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export function hashObject(kind: ObjectType, data: Uint8Array): string {
  return rustCall(() => addon.hashObject(kind, data));
}

export function commitParents(data: Uint8Array): string[] {
  return unpackIds(rustCall(() => addon.commitParents(data)));
}

export function tagTarget(z: Uint8Array, cut: boolean): string | null | "more" {
  try {
    return rustCall(() => addon.tagTarget(z, cut));
  } catch (e) {
    if (e instanceof InputError) throw new Error(`a stored tag cannot be read: ${e.message}`, { cause: e });

    throw e;
  }
}

export function applyDelta(base: Uint8Array, delta: Uint8Array, maxBytes: number): Buffer {
  try {
    return asBuffer(rustCall(() => addon.applyDelta(base, delta, maxBytes)));
  } catch (e) {
    if (e instanceof InputError || e instanceof LimitError) throw new Error(`a stored delta cannot be applied: ${e.message}`, { cause: e });

    throw e;
  }
}

export function isDotGit(name: Buffer): boolean {
  return rustCall(() => addon.isDotGit(name));
}

export const walksOf =
  (binding: Pick<Addon, "ReachWalk">): NewWalk =>
  (limits, targets, scope) => {
    const walk = rustCall(() => new binding.ReachWalk(limits, targets, scope));

    return {
      tips: (page) => rustCall(() => walk.tips(page)),
      step: (maxIds) => rustCall(() => walk.step(maxIds)),
      answer: (answers) => rustCall(() => walk.answer(answers)),
      reached: (ids) => rustCall(() => walk.reached(ids)),
      mark: (stored) => rustCall(() => walk.mark(stored)),
      work: () => rustCall(() => walk.work()),
      close: () => rustCall(() => walk.close()),
    };
  };

export const checksOf =
  (binding: Pick<Addon, "CheckWalk">): NewCheck =>
  (limits) => rustCall(() => new binding.CheckWalk(limits));

export const selectsOf =
  (binding: Pick<Addon, "SelectWalk">): NewSelect =>
  (limits, wants, common, includeTag) => {
    const walk = rustCall(() => new binding.SelectWalk(limits, wants, common, includeTag));

    return {
      step: (maxIds) => rustCall(() => walk.step(maxIds)),
      ids: () => rustCall(() => walk.ids(true)),
      answer: (answers) => rustCall(() => walk.answer(answers)),
      page: (ids, last) => rustCall(() => walk.page(ids, last)),
      work: () => rustCall(() => walk.work()),
      close: () => rustCall(() => walk.close()),
      plan: (thin) => {
        const plan = rustCall(() => walk.plan(thin));

        return {
          step: (maxIds) => rustCall(() => plan.step(maxIds)),
          ids: () => rustCall(() => plan.ids(true)),
          entries: () => rustCall(() => plan.entries(true)),
          answer: (bases) => rustCall(() => plan.answer(bases)),
          objects: () => rustCall(() => plan.objects()),
          deltas: () => rustCall(() => plan.deltas()),
          work: () => rustCall(() => plan.work()),
          close: () => rustCall(() => plan.close()),
        };
      },
    };
  };

export function closeAfterError(close: () => void): void {
  try {
    close();
  } catch {
  }
}

export async function withHandle<T>(close: () => void, use: (keepOpen: () => void) => T | Promise<T>): Promise<T> {
  let transferred = false;
  let result: T;

  try {
    result = await use(() => { transferred = true; });
  } catch (error) {
    closeAfterError(close);
    throw error;
  }

  if (!transferred) close();

  return result;
}
