// Parses what callers send: repo names, options objects, token scopes and lifetimes, and a host's
// file-API calls (commits, ref moves). Calls arrive as whatever JSON a client sent, whatever their
// declared types say, so everything is checked.
import { type CommitInput, type RefMove, fullRef, validRefName } from "grove-store";
import { fail } from "./errors.js";

// Cloudflare Artifacts' rule: a letter or digit, then letters, digits, '.', '_' and '-'; at most 63.
// A name ending in .git is refused too: its remote would end in .git.git.
const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const BRANCH_NAME_PATTERN = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])(?<!\.lock)$/;
const MAX_TEXT_OPTION_CHARS = 1000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 1000;
const DEFAULT_TOKEN_TTL_SECONDS = 86_400;
const MIN_TOKEN_TTL_SECONDS = 60;
const MAX_TOKEN_TTL_SECONDS = 31_536_000;

function isBranch(name: string): boolean {
  const ref = fullRef(name);

  return ref.startsWith("refs/heads/") && validRefName(ref);
}

export function checkName(name: unknown): string {
  if (typeof name !== "string" || !REPO_NAME_PATTERN.test(name) || name.endsWith(".git")) {
    fail("INVALID_REPO_NAME", `invalid repo name: ${String(name).slice(0, 80)}`);
  }

  return name;
}

type OptionFieldKind = "string" | "boolean" | "branch" | "integer";

type OptionValue = string | boolean | number;

/** Checks an options object has only `fields`, each of its kind. Left out is an empty one. */
function checkOpts(opts: unknown, fields: Record<string, OptionFieldKind>): Map<string, OptionValue> {
  const out = new Map<string, OptionValue>();

  if (opts === undefined || opts === null) return out;

  if (typeof opts !== "object" || Array.isArray(opts)) fail("INVALID_INPUT", "options must be an object");

  for (const [k, v] of Object.entries(opts)) {
    // An own field only: `constructor` and `__proto__` are names a caller can send.
    const kind = Object.hasOwn(fields, k) ? fields[k] : undefined;

    if (!kind) fail("INVALID_INPUT", `unknown option: ${k}`);

    // JSON has no undefined: a null option is one left out.
    if (v === undefined || v === null) continue;

    if (kind === "boolean" && typeof v !== "boolean") fail("INVALID_INPUT", `${k} must be true or false`);

    if (kind === "string" && (typeof v !== "string" || v.length > MAX_TEXT_OPTION_CHARS)) fail("INVALID_INPUT", `${k} must be a string of at most ${MAX_TEXT_OPTION_CHARS} characters`);

    if (kind === "branch" && (typeof v !== "string" || !BRANCH_NAME_PATTERN.test(v) || !isBranch(v))) fail("INVALID_INPUT", `${k} is not a valid branch name`);

    // Safe: an integer past 2^53 isn't the number it says, and every bound below assumes one that is.
    if (kind === "integer" && !Number.isSafeInteger(v)) fail("INVALID_INPUT", `${k} must be an integer`);

    if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") out.set(k, v);
  }

  return out;
}

const optionalString = (o: Map<string, OptionValue>, k: string) => {
  const v = o.get(k);

  return typeof v === "string" ? v : undefined;
};

const booleanFlag = (o: Map<string, OptionValue>, k: string) => o.get(k) === true;

export interface CreateOpts {
  description?: string;
  readOnly?: boolean;
  /** Cloudflare's name for the default branch of a new repo. */
  setDefaultBranch?: string;
}

export interface CheckedCreate {
  description: string | null;
  readOnly: boolean;
  defaultBranch: string;
}

export function createOpts(opts: unknown): CheckedCreate {
  const o = checkOpts(opts, { description: "string", readOnly: "boolean", setDefaultBranch: "branch" });

  return { description: optionalString(o, "description") ?? null, readOnly: booleanFlag(o, "readOnly"), defaultBranch: optionalString(o, "setDefaultBranch") ?? "main" };
}

export interface ForkOpts {
  description?: string;
  readOnly?: boolean;
  defaultBranchOnly?: boolean;
}

/** What a fork does to the new repo: Cloudflare's fork options that change it. */
export interface ForkPolicy {
  readOnly: boolean;
  defaultBranchOnly: boolean;
}

export interface CheckedFork extends ForkPolicy {
  description: string | null;
}

export function forkOpts(opts: unknown): CheckedFork {
  const o = checkOpts(opts, { description: "string", readOnly: "boolean", defaultBranchOnly: "boolean" });

  // Cloudflare's declaration: defaultBranchOnly defaults to true.
  return { description: optionalString(o, "description") ?? null, readOnly: booleanFlag(o, "readOnly"), defaultBranchOnly: o.get("defaultBranchOnly") !== false };
}

/** A fork's policy as it travels to the new repo (a host's request): checked again on arrival. */
export function forkPolicy(input: unknown): ForkPolicy {
  const o = checkOpts(input, { readOnly: "boolean", defaultBranchOnly: "boolean" });

  return { readOnly: booleanFlag(o, "readOnly"), defaultBranchOnly: booleanFlag(o, "defaultBranchOnly") };
}

export interface ListOpts {
  limit?: number;
  cursor?: string;
}

export function listOpts(opts: unknown): { limit: number; cursor: string | null } {
  const o = checkOpts(opts, { limit: "integer", cursor: "string" });
  const limit = o.get("limit") ?? DEFAULT_LIST_LIMIT;

  if (typeof limit !== "number" || limit < 1 || limit > MAX_LIST_LIMIT) fail("INVALID_INPUT", `limit must be 1..${MAX_LIST_LIMIT}`);

  return { limit, cursor: optionalString(o, "cursor") ?? null };
}

export interface LogOpts {
  ref?: string;
  limit?: number;
  offset?: number;
}

export interface CheckedLog {
  ref: string;
  limit: number;
  offset: number;
}

/** `log`'s options, as Cloudflare's declaration has them: ref HEAD, limit 50 (a larger one is cut to 1000), offset 0. */
export function logOpts(opts: unknown): CheckedLog {
  const o = checkOpts(opts, { ref: "string", limit: "integer", offset: "integer" });
  const ref = o.get("ref") ?? "HEAD";
  const limit = o.get("limit") ?? DEFAULT_LOG_LIMIT;
  const offset = o.get("offset") ?? 0;

  if (typeof ref !== "string" || ref === "") fail("INVALID_INPUT", "ref must be a non-empty string");

  if (typeof limit !== "number" || limit < 1) fail("INVALID_INPUT", "limit must be a whole number of at least 1");

  if (typeof offset !== "number" || offset < 0) fail("INVALID_INPUT", "offset must be a whole number of at least 0");

  return { ref, limit: Math.min(limit, MAX_LOG_LIMIT), offset };
}

/** A hash a read names: a lowercase, 40-character SHA-1. */
export function checkHash(hash: unknown): string {
  if (!isOid(hash)) fail("INVALID_INPUT", "hash must be a lowercase, 40-character SHA-1");

  return hash;
}

export interface FileArgs {
  ref: string;
  path: string;
}

// The store refuses a ref or a path over 4,096 bytes; one of more characters than that is refused
// here, before a host sends it anywhere.
const MAX_REF_OR_PATH_CHARS = 4096;

/** `readFile`'s arguments: a ref and a path, both non-empty and neither longer than the store reads. */
export function fileArgs(args: unknown): FileArgs {
  const a = asPlainRecord(args, "readFile's argument");

  const nonEmpty = (v: unknown, what: string) => {
    if (!isText(v) || v === "") return fail("INVALID_INPUT", `${what} must be a non-empty string`);

    return v.length > MAX_REF_OR_PATH_CHARS ? fail("INVALID_INPUT", `${what} is over 4,096 characters`) : v;
  };

  for (const k of Object.keys(a)) if (k !== "ref" && k !== "path") fail("INVALID_INPUT", `unknown option: ${k}`);

  return { ref: nonEmpty(a.ref, "ref"), path: nonEmpty(a.path, "path") };
}

export type Scope = "read" | "write";

export function checkScope(scope: unknown): Scope {
  if (scope === undefined || scope === null) return "write";

  if (scope !== "read" && scope !== "write") fail("INVALID_INPUT", "scope must be read or write");

  return scope;
}

/** Token lifetimes, in seconds: a minute to a year; a day when left out. */
export function checkTtl(ttl: unknown): number {
  if (ttl === undefined || ttl === null) return DEFAULT_TOKEN_TTL_SECONDS;

  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < MIN_TOKEN_TTL_SECONDS || ttl > MAX_TOKEN_TTL_SECONDS) {
    fail("INVALID_TTL", `ttl must be an integer from ${MIN_TOKEN_TTL_SECONDS} to ${MAX_TOKEN_TTL_SECONDS} seconds`);
  }

  return ttl;
}

export function checkText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TEXT_OPTION_CHARS) fail("INVALID_INPUT", `${what} must be a non-empty string`);

  return value;
}

const isText = (v: unknown): v is string => typeof v === "string";
const isOid = (v: unknown): v is string => isText(v) && /^[0-9a-f]{40}$/.test(v);

function asPlainRecord(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail("INVALID_INPUT", `${what} must be an object`);

  return Object.fromEntries(Object.entries(v));
}

/**
 * A commit call's input: string or byte contents (null deletes), a message, maybe a branch, expect
 * and author. `changes` is an object of path to content, or a list of [path, content] pairs: a
 * transport may lose a key named `__proto__` (RivetKit's CBOR does), but never a pair.
 */
export function commitInput(input: unknown): CommitInput {
  const o = asPlainRecord(input, "a commit");
  const pairs: unknown[] = Array.isArray(o.changes) ? o.changes : Object.entries(asPlainRecord(o.changes, "changes"));

  // fromEntries defines each path as a key, `__proto__` too, where assigning it would set the prototype.
  const changes = Object.fromEntries(pairs.map((pair): [string, string | Uint8Array | null] => {
    if (!Array.isArray(pair) || pair.length !== 2) fail("INVALID_INPUT", "a change must be a [path, content] pair");

    const [path, content]: unknown[] = pair;

    if (!isText(path)) fail("INVALID_INPUT", "a change's path must be a string");

    if (content !== null && !isText(content) && !(content instanceof Uint8Array)) fail("INVALID_INPUT", `the content of ${path.slice(0, 80)} must be a string, bytes or null`);

    return [path, content];
  }));

  if (!isText(o.message)) fail("INVALID_INPUT", "message must be a string");

  const c: CommitInput = { changes, message: o.message };

  if (o.branch !== undefined) {
    if (!isText(o.branch) || !isBranch(o.branch)) fail("INVALID_INPUT", "branch is not a valid branch name");

    c.branch = o.branch;
  }

  if (o.expect !== undefined) c.expect = o.expect === null || isOid(o.expect) ? o.expect : fail("INVALID_INPUT", "expect must be a commit id or null");

  if (o.author !== undefined) {
    const a = asPlainRecord(o.author, "author");

    if (!isText(a.name) || !isText(a.email)) fail("INVALID_INPUT", "author needs a name and an email");

    c.author = { name: a.name, email: a.email };
  }

  return c;
}

/** An updateRefs call's input: moves of a ref name from a commit id (or null) to one (or null). */
export function refMoves(input: unknown): RefMove[] {
  if (!Array.isArray(input)) fail("INVALID_INPUT", "moves must be a list");

  return input.map((m: unknown) => {
    const o = asPlainRecord(m, "a move");
    const oidOrNull = (v: unknown) => (v === null || isOid(v) ? v : fail("INVALID_INPUT", "expect and to must be commit ids or null"));

    if (!isText(o.name)) fail("INVALID_INPUT", "a move needs a ref name");

    return { name: o.name, expect: oidOrNull(o.expect), to: oidOrNull(o.to) };
  });
}
