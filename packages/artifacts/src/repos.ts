// A namespace's repo rows: the incarnation each name has, and the make under way for it.
import { TOKENS_SCHEMA } from "./tokens.js";

export type RepoState = "creating" | "forking" | "copying" | "ready";

export type RepoRow = {
  name: string;
  /** The incarnation: hosts address the repo's database by it. */
  id: string;
  state: RepoState;
  description: string | null;
  default_branch: string;
  read_only: number;
  /** Where a fork or copy came from: `artifacts:<namespace>/<repo>`, and that repo's id. */
  source: string | null;
  source_id: string | null;
  /** A fork that keeps only the default branch. */
  branch_only: number;
  created_at: string;
  updated_at: string;
  op: string | null;
  lease: string | null;
  lease_until: number;
};

/** How a repo comes to be: made empty, or forked (by the host, or as a copy when it refuses). */
export type Kind = "create" | "fork";

/** Everything a make was asked for; a retry resumes it only if it asks for the same. */
export interface Intent {
  description: string | null;
  defaultBranch: string;
  readOnly: boolean;
  fork: { source: string; sourceId: string; defaultBranchOnly: boolean } | null;
}

/** A make under way, as its runner holds it. */
export interface Operation {
  name: string;
  id: string;
  /** The operation's id: fixed when it begins, kept by a retry that resumes it. */
  op: string;
  /** This runner's lease on it. */
  lease: string;
  state: RepoState;
  /** The intent as recorded: what a resumed operation goes on with. */
  intent: Intent;
}

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, description TEXT,
    default_branch TEXT NOT NULL, read_only INTEGER NOT NULL, source TEXT, source_id TEXT, branch_only INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, op TEXT, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0)`,
  TOKENS_SCHEMA,
  "CREATE TABLE IF NOT EXISTS doomed (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
];

export const STATE_OF = { create: "creating", fork: "forking" } as const satisfies Record<Kind, "creating" | "forking">;
export const isMaking = (row: RepoRow) => row.state !== "ready";
export const isFork = (row: RepoRow) => row.state === "forking" || row.state === "copying";

export function intentOf(row: RepoRow): Intent {
  const fork = row.source !== null && row.source_id !== null ? { source: row.source, sourceId: row.source_id, defaultBranchOnly: row.branch_only === 1 } : null;

  return { description: row.description, defaultBranch: row.default_branch, readOnly: row.read_only === 1, fork };
}

export function sameIntent(a: Intent, b: Intent): boolean {
  const sameFork = a.fork === null || b.fork === null
    ? a.fork === b.fork
    : a.fork.source === b.fork.source && a.fork.sourceId === b.fork.sourceId && a.fork.defaultBranchOnly === b.fork.defaultBranchOnly;

  return sameFork && a.description === b.description && a.defaultBranch === b.defaultBranch && a.readOnly === b.readOnly;
}

export function operationOf(row: RepoRow): Operation {
  if (row.op === null || row.lease === null) throw new Error(`repo ${row.name} has no operation`);

  return { name: row.name, id: row.id, op: row.op, lease: row.lease, state: row.state, intent: intentOf(row) };
}

