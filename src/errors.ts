import { UserError } from "rivetkit";

// Cloudflare Artifacts' numeric error codes, sent beside the string code as `metadata.code`.
export const CODES = {
  INVALID_INPUT: 10100, INVALID_REPO_NAME: 10101, INVALID_TTL: 10103, NOT_FOUND: 10200,
  ALREADY_EXISTS: 10201, FORK_IN_PROGRESS: 10303, INTERNAL_ERROR: 10400,
} as const;

export type Code = keyof typeof CODES;

export function fail(code: Code, message: string): never {
  throw new UserError(message, { code, metadata: { code: CODES[code] } });
}
