// The store's one link to the Rust format layer's Node addon (`grove-format-napi`): every
// wrapper and walk driver calls through here, and nothing else in the store imports the addon.
// The server reports an AddonLoadError before it starts listening.
import { AddonLoadError, InputError, LimitError } from "../errors.js";
import type { NewCheck } from "./checked.js";
import type { ObjectType } from "./objects.js";
import type { NewWalk } from "./reached.js";
import type { NewSelect } from "./selected.js";

export type Addon = typeof import("grove-format-napi");

/** A special file in a tree whose blob git's strict fsck checks. */
export type SpecialFile = "gitmodules" | "gitattributes";

async function loaded(): Promise<Addon> {
  try {
    return await import("grove-format-napi");
  } catch (e) {
    throw new AddonLoadError("the Node addon did not load: build it with scripts/build-addon.sh", { cause: e });
  }
}

/** The Node addon, loaded once as this module loads. */
export const addon: Addon = await loaded();

/** The most a JavaScript number counts exactly: what the store's "no limit" (Infinity) becomes for the core, which takes no infinity. */
export const NO_LIMIT_BYTES = Number.MAX_SAFE_INTEGER;

/** The most entries a pack's header can count: the store's "no limit" on objects. */
const NO_LIMIT_OBJECTS = 2 ** 32 - 1;

/**
 * A store's setting as the core takes it. The addon refuses a limit that is not a whole number,
 * or past what its field holds (`napi.bad_number`), and stays strict. A fraction is floored here:
 * every size and count the store compares with a limit is a whole number. A setting larger than
 * the core takes, Infinity included, is clamped to the largest it takes, which no read can reach.
 * A negative or NaN setting is left for the addon to refuse.
 */
export const bytesLimit = (n: number) => Math.min(Math.floor(n), NO_LIMIT_BYTES);

export const objectsLimit = (n: number) => Math.min(Math.floor(n), NO_LIMIT_OBJECTS);

/**
 * An error the addon threw as the store's own, by whose fault the core says it is (`blame`): a
 * limit's becomes a LimitError, the caller's input an InputError, each keeping the Rust's message
 * and `code`. The host's own (out of memory, a panic, a closed handle, a broken invariant, a
 * failed deflate, or a bad argument number) stays the addon's Error. napi's own type errors have
 * no `blame` and stay as they are, never blamed on input.
 */
export function translated(error: Error): Error {
  if (!("code" in error) || !("blame" in error)) return error;

  const code = String(error.code);

  if (error.blame === "limit") return Object.assign(new LimitError(error.message, { cause: error }), { code });

  if (error.blame === "input") return Object.assign(new InputError(error.message, { cause: error }), { code });

  return error;
}

/** Runs a call into the addon, throwing what it throws as the store's error. */
export function rustCall<T>(call: () => T): T {
  try {
    return call();
  } catch (e) {
    throw translated(e instanceof Error ? e : new Error(String(e)));
  }
}

/** A view of `bytes` as a Buffer, not a copy. */
export const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A check through the addon: the problem's text, or null; memory or a panic is thrown, never a problem. */
function rustProblem(check: () => void): string | null {
  try {
    check();

    return null;
  } catch (e) {
    const error = translated(e instanceof Error ? e : new Error(String(e)));

    if (error instanceof InputError) return error.message;

    throw error;
  }
}

/** The SHA-1 id of a git object of type `kind` with content `data`. */
export function hashObject(kind: ObjectType, data: Uint8Array): string {
  return rustCall(() => addon.hashObject(kind, data));
}

/** Why a commit, tree or tag is not well formed by `git fsck --strict`'s rules, or null. */
export function fsckObject(type: ObjectType, data: Buffer): string | null {
  return rustProblem(() => addon.checkObject(type, data));
}

/** What a .gitmodules or .gitattributes says that git refuses, or null. */
export function specialFileProblem(kind: SpecialFile, blob: Buffer): string | null {
  return rustProblem(() => addon.checkSpecial(kind, blob));
}

/** Whether a filesystem reads `name` as `.git`. */
export function isDotGit(name: Buffer): boolean {
  return rustCall(() => addon.isDotGit(name));
}

/**
 * A binding's walks as reached.ts's and marked.ts's drivers take them: each call's error made the
 * store's (`translated`), so that a walk past its memory is a LimitError, and a stored object it
 * cannot read an InputError with the core's code.
 */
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

/** A binding's push check as checked.ts's driver takes it: each call's error made the store's (`translated`). */
export const checksOf =
  (binding: Pick<Addon, "CheckWalk">): NewCheck =>
  (limits) => {
    const check = rustCall(() => new binding.CheckWalk(limits));

    return {
      root: (id, mustBe) => rustCall(() => check.root(id, mustBe)),
      step: (maxIds) => rustCall(() => check.step(maxIds)),
      answer: (answers) => rustCall(() => check.answer(answers)),
      specials: () => rustCall(() => check.specials()),
      kept: (id, kind, problem) => rustCall(() => check.kept(id, kind, problem)),
      judge: (id, kind, blob) => rustCall(() => check.judge(id, kind, blob)),
      refusal: () => rustCall(() => check.refusal()),
      checked: () => rustCall(() => check.checked()),
      parentCount: () => rustCall(() => check.parentCount()),
      parents: (start, limit) => rustCall(() => check.parents(start, limit)),
      reached: (ids) => rustCall(() => check.reached(ids)),
      forget: () => rustCall(() => check.forget()),
      work: () => rustCall(() => check.work()),
      close: () => rustCall(() => check.close()),
    };
  };

/** A binding's selection as selected.ts's driver takes it: each call's error made the store's (`translated`), and `plan` the plan it makes. */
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

/** Releases a handle without replacing the error already being reported. */
export function closeAfterError(close: () => void): void {
  try {
    close();
  } catch {
    // The first error stands.
  }
}
