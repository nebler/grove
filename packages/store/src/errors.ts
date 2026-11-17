// Errors a caller acts on. Anything else thrown by the store is a bug or a broken database.

/** Over one of the store's limits (`Limits`); nothing was stored. */
export class LimitError extends Error {}

/** A ref wasn't where the caller expected it: someone else moved it first. */
export class ConflictError extends Error {
  constructor(
    readonly ref: string,
    readonly expected: string | null,
    readonly current: string | null,
  ) {
    super(`${ref} moved: expected ${expected ?? "none"}, is ${current ?? "none"}`);
  }
}

/** The repository is read-only; nothing moves. */
export class ReadOnlyError extends Error {
  constructor() {
    super("repository is read-only");
  }
}

/** A ref, commit or path the caller named doesn't exist. */
export class NotFoundError extends Error {}

/** Input the store can't take, such as a path no commit may write. */
export class InputError extends Error {}

/**
 * A lifecycle write carried an older fence than one that already landed: a later runner took
 * the making of this repository over (or finished it), so this one stops, having changed nothing.
 */
export class FencedError extends Error {
  constructor(readonly fence: number, readonly current: number) {
    super(`fence ${fence} is older than ${current}: a later runner is making this repository`);
  }
}

/**
 * An object the graph names isn't stored: a read raced a gc that collected what it began with
 * (files.ts's `steady` reads again), or the database is broken.
 */
export class MissingObject extends Error {}
