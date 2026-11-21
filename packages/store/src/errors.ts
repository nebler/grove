
export class LimitError extends Error {}

export class BusyError extends LimitError {
  constructor(message = "server busy, try again") {
    super(message);
  }
}

export class ConflictError extends Error {
  constructor(
    readonly ref: string,
    readonly expected: string | null,
    readonly current: string | null,
  ) {
    super(`${ref} moved: expected ${expected ?? "none"}, is ${current ?? "none"}`);
  }
}

export class ReadOnlyError extends Error {
  constructor(message = "repository is read-only") {
    super(message);
  }
}

export class NotFoundError extends Error {}

export class InputError extends Error {}

export class MissingObject extends Error {}

export class AddonLoadError extends Error {}
