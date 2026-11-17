// A namespace's repo rows: the incarnation each name has, and the make under way for it.
import type { Sql } from "grove-store";
import { TOKENS_SCHEMA, deleteTokens } from "./tokens.js";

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
  /** When a push last moved one of its refs, as an ISO date: the repo's host records it. */
  last_push_at: string | null;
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
  /**
   * This runner's fence: larger than any earlier runner's in the namespace. Each write the host
   * makes on the new repo carries it, and lands only if no larger one has (grove-store's lifecycle.ts).
   */
  fence: number;
  state: RepoState;
  /** The intent as recorded: what a resumed operation goes on with. */
  intent: Intent;
  /** A failed make's incarnation this one took the name from: a tombstone, for the runner to destroy. */
  replaced?: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, description TEXT,
    default_branch TEXT NOT NULL, read_only INTEGER NOT NULL, source TEXT, source_id TEXT, branch_only INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, op TEXT, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, last_push_at TEXT)`,
  TOKENS_SCHEMA,
  "CREATE TABLE IF NOT EXISTS doomed (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
  // The last fence handed out (Operation.fence).
  "CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, v INTEGER NOT NULL)",
];

/** Creates the tables, and adds the columns a namespace made before them lacks. Safe to repeat. */
export async function migrate(d: Sql): Promise<void> {
  for (const statement of SCHEMA) await d.execute(statement);

  const columns = new Set((await d.execute<{ name: string }>("PRAGMA table_info(repos)")).map((c) => c.name));

  if (!columns.has("last_push_at")) await d.execute("ALTER TABLE repos ADD COLUMN last_push_at TEXT");
}

/** A new fence, larger than every one before it in this namespace. */
export async function nextFence(tx: Sql): Promise<number> {
  const [r] = await tx.execute<{ v: number }>("INSERT INTO counters (k, v) VALUES ('fence', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1 RETURNING v");

  return Number(r?.v ?? 0);
}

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

export function operationOf(row: RepoRow, fence: number): Operation {
  if (row.op === null || row.lease === null) throw new Error(`repo ${row.name} has no operation`);

  return { name: row.name, id: row.id, op: row.op, lease: row.lease, fence, state: row.state, intent: intentOf(row) };
}


/** The row becomes a tombstone, and its tokens go: the name is free, and the incarnation is the host's to destroy. */
export async function tombstone(tx: Sql, row: RepoRow): Promise<void> {
  await tx.execute("INSERT OR IGNORE INTO doomed (id, name) VALUES (?, ?)", row.id, row.name);
  await tx.execute("DELETE FROM repos WHERE id = ?", row.id);
  await deleteTokens(tx, row.id);
}
