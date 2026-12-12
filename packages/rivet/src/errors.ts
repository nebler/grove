import { BusyError, ConflictError, InputError, LimitError, NotFoundError, ReadOnlyError } from "grove-store";
import { RivetError, UserError } from "rivetkit";

const STORE_ERRORS = { busy: BusyError, limit: LimitError, invalid_input: InputError, not_found: NotFoundError, read_only: ReadOnlyError };

type StoreCode = keyof typeof STORE_ERRORS;

const isStoreCode = (code: string): code is StoreCode => Object.hasOwn(STORE_ERRORS, code);

const storeCodeOf = (e: Error): StoreCode | null => Object.keys(STORE_ERRORS).filter(isStoreCode).find((code) => e instanceof STORE_ERRORS[code]) ?? null;

interface ConflictMetadata {
  ref: string;
  expected: string | null;
  current: string | null;
}

export function userErrorOf(e: Error): Error {
  if (e instanceof UserError) return e;

  if (e instanceof ConflictError) {
    const metadata: ConflictMetadata = { ref: e.ref, expected: e.expected, current: e.current };

    return new UserError(e.message, { code: "conflict", metadata });
  }

  const code = storeCodeOf(e);

  return code === null ? e : new UserError(e.message, { code });
}

export async function runStoreAction<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw userErrorOf(e instanceof Error ? e : new Error(String(e)));
  }
}

export interface StoreErrorFields {
  code: string;
  message: string;
  metadata?: unknown;
}

export function storeErrorOf({ code, message, metadata }: StoreErrorFields): Error | null {
  if (code === "conflict") {
    // SAFETY: userErrorOf, which every actor sends a conflict through, gives its metadata this shape.
    const meta = metadata as ConflictMetadata;

    return new ConflictError(meta.ref, meta.expected, meta.current);
  }

  return isStoreCode(code) ? new STORE_ERRORS[code](message) : null;
}

export async function unwrapStoreError<T>(pendingAction: Promise<T>): Promise<T> {
  try {
    return await pendingAction;
  } catch (e) {
    if (!RivetError.isRivetError(e) || e.group !== "user") throw e;

    throw storeErrorOf(e) ?? e;
  }
}

export const isActorNotFound = (e: Error) => RivetError.isRivetError(e) && e.group === "actor" && e.code === "not_found";
