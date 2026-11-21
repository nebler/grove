// Errors a caller acts on. Anything else thrown by the store is a bug or a broken database.

/** Over one of the store's limits (`Limits`). No ref moved; what a push stored before the limit stays in quarantine until a gc deletes it. */
export class LimitError extends Error {}

export class BusyError extends LimitError {
  constructor(message = "server busy, try again") {
    super(message);
  }
}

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
  constructor(message = "repository is read-only") {
    super(message);
  }
}

/** A ref, commit or path the caller named doesn't exist. */
export class NotFoundError extends Error {}

/** Input the store can't take, such as a path no commit may write. */
export class InputError extends Error {}

/** An object the graph names isn't stored: the database is broken. */
export class MissingObject extends Error {}

/** The native format addon could not load during startup. */
export class AddonLoadError extends Error {}
