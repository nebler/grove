// Cloudflare Artifacts' errors: a string code and its number, in one table.
// https://developers.cloudflare.com/artifacts/api/errors/
import { BusyError, InputError, LimitError, NotFoundError } from "grove-store";

const ARTIFACTS_NUMERIC_CODE = {
  INVALID_INPUT: 10100,
  INVALID_REPO_NAME: 10101,
  INVALID_TTL: 10103,
  INVALID_URL: 10104,
  REMOTE_AUTH_REQUIRED: 10106,
  NOT_FOUND: 10200,
  ALREADY_EXISTS: 10201,
  // In Cloudflare's declarations (get() of a repo still being made), but its errors page gives it
  // no number: 0 until Cloudflare publishes one.
  CREATE_IN_PROGRESS: 0,
  IMPORT_IN_PROGRESS: 10302,
  FORK_IN_PROGRESS: 10303,
  INTERNAL_ERROR: 10400,
  UPSTREAM_UNAVAILABLE: 10401,
  MEMORY_LIMIT: 10402,
} as const;

const MAX_ERROR_MESSAGE_CHARS = 300;

export type ArtifactsErrorCode = keyof typeof ARTIFACTS_NUMERIC_CODE;

export class ArtifactsError extends Error {
  override readonly name = "ArtifactsError";
  readonly numericCode: number;

  constructor(
    readonly code: ArtifactsErrorCode,
    message: string,
    cause?: Error,
  ) {
    super(message, { cause });
    this.numericCode = ARTIFACTS_NUMERIC_CODE[code];
  }
}

export function fail(code: ArtifactsErrorCode, message: string): never {
  throw new ArtifactsError(code, message);
}

/**
 * The Artifacts error for anything a call threw: ours as they are, the store's by what they
 * mean, and anything else as INTERNAL_ERROR, so callers always get a code. An unexpected error's
 * text stays out of the message (it may name SQL or storage); it is the cause, for the host's log.
 */
export function toArtifactsError(e: Error): ArtifactsError {
  if (e instanceof ArtifactsError) return e;

  const message = e.message.slice(0, MAX_ERROR_MESSAGE_CHARS);

  if (e instanceof BusyError) return new ArtifactsError("UPSTREAM_UNAVAILABLE", message);

  if (e instanceof LimitError || e instanceof InputError) return new ArtifactsError("INVALID_INPUT", message);

  if (e instanceof NotFoundError) return new ArtifactsError("NOT_FOUND", message);

  return new ArtifactsError("INTERNAL_ERROR", "internal error", e);
}
