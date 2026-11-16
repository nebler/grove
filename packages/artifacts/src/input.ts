// Parses what callers send: repo names, options objects, token scopes and lifetimes. Calls arrive
// as whatever JSON a client sent, whatever their declared types say, so everything is checked.
import { fail } from "./errors.js";

// Cloudflare Artifacts' rule: a letter or digit, then letters, digits, '.', '_' and '-'; at most 63.
// A name ending in .git is refused too: its remote would end in .git.git.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])(?<!\.lock)$/;
const MAX_TEXT = 1000;

export function checkName(name: unknown): string {
  if (typeof name !== "string" || !NAME.test(name) || name.endsWith(".git")) {
    fail("INVALID_REPO_NAME", `invalid repo name: ${String(name).slice(0, 80)}`);
  }

  return name;
}

type Kind = "string" | "boolean" | "branch" | "integer";

type Value = string | boolean | number;

/** Checks an options object has only `fields`, each of its kind. Left out is an empty one. */
function checkOpts(opts: unknown, fields: Record<string, Kind>): Map<string, Value> {
  const out = new Map<string, Value>();

  if (opts === undefined || opts === null) return out;

  if (typeof opts !== "object" || Array.isArray(opts)) fail("INVALID_INPUT", "options must be an object");

  for (const [k, v] of Object.entries(opts)) {
    const kind = fields[k];

    if (!kind) fail("INVALID_INPUT", `unknown option: ${k}`);

    // JSON has no undefined: a null option is one left out.
    if (v === undefined || v === null) continue;

    if (kind === "boolean" && typeof v !== "boolean") fail("INVALID_INPUT", `${k} must be true or false`);

    if (kind === "string" && (typeof v !== "string" || v.length > MAX_TEXT)) fail("INVALID_INPUT", `${k} must be a string of at most ${MAX_TEXT} characters`);

    if (kind === "branch" && (typeof v !== "string" || !BRANCH.test(v))) fail("INVALID_INPUT", `${k} is not a valid branch name`);

    if (kind === "integer" && !Number.isInteger(v)) fail("INVALID_INPUT", `${k} must be an integer`);

    if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") out.set(k, v);
  }

  return out;
}

const str = (o: Map<string, Value>, k: string) => {
  const v = o.get(k);

  return typeof v === "string" ? v : undefined;
};

const bool = (o: Map<string, Value>, k: string) => o.get(k) === true;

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

  return { description: str(o, "description") ?? null, readOnly: bool(o, "readOnly"), defaultBranch: str(o, "setDefaultBranch") ?? "main" };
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
  return { description: str(o, "description") ?? null, readOnly: bool(o, "readOnly"), defaultBranchOnly: o.get("defaultBranchOnly") !== false };
}

/** A fork's policy as it travels to the new repo (Rivet's fork input, for one): checked again on arrival. */
export function forkPolicy(input: unknown): ForkPolicy {
  const { readOnly, defaultBranchOnly } = forkOpts(input);

  return { readOnly, defaultBranchOnly };
}

export interface ListOpts {
  limit?: number;
  cursor?: string;
}

export function listOpts(opts: unknown): { limit: number; cursor: string | null } {
  const o = checkOpts(opts, { limit: "integer", cursor: "string" });
  const limit = o.get("limit") ?? 50;

  if (typeof limit !== "number" || limit < 1 || limit > 200) fail("INVALID_INPUT", "limit must be 1..200");

  return { limit, cursor: str(o, "cursor") ?? null };
}

export type Scope = "read" | "write";

export function checkScope(scope: unknown): Scope {
  if (scope === undefined || scope === null) return "write";

  if (scope !== "read" && scope !== "write") fail("INVALID_INPUT", "scope must be read or write");

  return scope;
}

/** Token lifetimes, in seconds: a minute to a year; a day when left out. */
export function checkTtl(ttl: unknown): number {
  if (ttl === undefined || ttl === null) return 86_400;

  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 60 || ttl > 31_536_000) fail("INVALID_TTL", "ttl must be an integer from 60 to 31536000 seconds");

  return ttl;
}

export function checkText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TEXT) fail("INVALID_INPUT", `${what} must be a non-empty string`);

  return value;
}
