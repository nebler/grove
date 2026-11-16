// Parses what arrives from outside: action arguments, a fork's input, a copy's captured refs.
// The only place that looks at the runtime type of a value.
import { fail } from "./errors.ts";

// Cloudflare Artifacts' rule: a letter or digit, then letters, digits, '.', '_' and '-'; at most 63.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/;

export function checkName(name: unknown): string {
  if (typeof name !== "string" || !NAME.test(name)) fail("INVALID_REPO_NAME", `invalid repo name: ${String(name).slice(0, 80)}`);

  return name;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type Kind = "string" | "boolean" | "branch" | "integer";

type Value = string | boolean | number;

/** Checks an options object has only `fields`, each of its kind. */
function checkOpts(opts: unknown, fields: Record<string, Kind>): Record<string, Value> {
  if (opts === undefined) return {};

  if (!isObject(opts)) fail("INVALID_INPUT", "options must be an object");

  const out: Record<string, Value> = {};

  for (const [k, v] of Object.entries(opts)) {
    const kind = fields[k];

    if (!kind) fail("INVALID_INPUT", `unknown option: ${k}`);

    if (kind === "boolean" && typeof v !== "boolean") fail("INVALID_INPUT", `${k} must be true or false`);

    if (kind === "string" && (typeof v !== "string" || v.length > 1000)) fail("INVALID_INPUT", `${k} must be a string of at most 1000 characters`);

    if (kind === "branch" && (typeof v !== "string" || !BRANCH.test(v))) fail("INVALID_INPUT", `${k} is not a valid branch name`);

    if (kind === "integer" && !Number.isInteger(v)) fail("INVALID_INPUT", `${k} must be an integer`);

    if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") out[k] = v;
  }

  return out;
}

const str = (o: Record<string, Value>, k: string) => (typeof o[k] === "string" ? o[k] : undefined);
const bool = (o: Record<string, Value>, k: string) => (typeof o[k] === "boolean" ? o[k] : undefined);

export interface CreateOpts {
  description?: string;
  defaultBranch?: string;
}

export function createOpts(opts: unknown): CreateOpts {
  const o = checkOpts(opts, { description: "string", defaultBranch: "branch" });
  const out: CreateOpts = {};
  const description = str(o, "description");
  const defaultBranch = str(o, "defaultBranch");

  if (description !== undefined) out.description = description;

  if (defaultBranch !== undefined) out.defaultBranch = defaultBranch;

  return out;
}

export interface ForkInput {
  readOnly?: boolean;
  defaultBranchOnly?: boolean;
  description?: string;
}

export function forkOpts(opts: unknown): ForkInput {
  const o = checkOpts(opts, { description: "string", readOnly: "boolean", defaultBranchOnly: "boolean" });
  const out: ForkInput = {};
  const description = str(o, "description");
  const readOnly = bool(o, "readOnly");
  const defaultBranchOnly = bool(o, "defaultBranchOnly");

  if (description !== undefined) out.description = description;

  if (readOnly !== undefined) out.readOnly = readOnly;

  if (defaultBranchOnly !== undefined) out.defaultBranchOnly = defaultBranchOnly;

  return out;
}

export interface ListOpts {
  limit?: number;
}

export function listLimit(opts: unknown): number {
  const limit = checkOpts(opts, { limit: "integer" }).limit ?? 50;

  if (typeof limit !== "number" || limit < 1 || limit > 200) fail("INVALID_INPUT", "limit must be 1..200");

  return limit;
}

export function ttlSeconds(ttl: unknown): number {
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 60 || ttl > 31_536_000) fail("INVALID_TTL", "ttl must be 60..31536000 seconds");

  return ttl;
}

/** The refs a copy captured from its source before copying objects. */
export interface CapturedRefs {
  refs: Record<string, string>;
  defaultBranch: string;
  description: string;
}

export function capturedRefs(value: unknown): CapturedRefs {
  if (!isObject(value) || !isObject(value.refs) || typeof value.defaultBranch !== "string" || typeof value.description !== "string") {
    throw new Error("copy: bad refs from the source");
  }

  const refs: Record<string, string> = {};

  for (const [name, oid] of Object.entries(value.refs)) {
    if (typeof oid !== "string") throw new Error(`copy: bad ref ${name}`);

    refs[name] = oid;
  }

  return { refs, defaultBranch: value.defaultBranch, description: value.description };
}
