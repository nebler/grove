// A namespace's repo rows: the incarnation each name has, and the make under way for it.
import type { Sql } from "grove-store";
import { TOKENS_SCHEMA, deleteTokens } from "./tokens.js";

export type RepoState = "creating" | "forking" | "ready";

export type RepoRow = {
  name: string;
  /** The incarnation: hosts address the repo's database by it. */
  id: string;
  state: RepoState;
  description: string | null;
  default_branch: string;
  read_only: number;
  /** Where a fork came from: `artifacts:<namespace>/<repo>`, and that repo's id. */
  source: string | null;
  source_id: string | null;
  /** A fork that keeps only the default branch. */
  branch_only: number;
  created_at: string;
  updated_at: string;
  /** Until when the make under way holds the name; 0 once it is ready. */
  lease_until: number;
  /** When a push last moved one of its refs, as an ISO date: the repo's host records it. */
  last_push_at: string | null;
};

/** How a repo comes to be: made empty, or forked (by the host, or as a clone when it refuses). */
export type Kind = "create" | "fork";

/** Everything a make was asked for, recorded in its row. */
export interface Intent {
  description: string | null;
  defaultBranch: string;
  readOnly: boolean;
  fork: { source: string; sourceId: string; defaultBranchOnly: boolean } | null;
}

/** A make under way, as its runner holds it: one incarnation, which no other runner ever takes. */
export interface Operation {
  name: string;
  id: string;
  /** A lapsed make's incarnation this one took the name from: a tombstone, for the runner to destroy. */
  replaced?: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, description TEXT,
    default_branch TEXT NOT NULL, read_only INTEGER NOT NULL, source TEXT, source_id TEXT, branch_only INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, last_push_at TEXT)`,
  ...TOKENS_SCHEMA,
  "CREATE TABLE IF NOT EXISTS doomed (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
];

/** Creates the tables, and brings a namespace made before them up to date. Safe to repeat. */
export async function migrate(d: Sql): Promise<void> {
  for (const statement of SCHEMA) await d.execute(statement);

  const columns = new Set((await d.execute<{ name: string }>("PRAGMA table_info(repos)")).map((c) => c.name));

  if (!columns.has("last_push_at")) await d.execute("ALTER TABLE repos ADD COLUMN last_push_at TEXT");

  // What resuming a make needed: its operation and runner ids, and the fences' counter.
  for (const column of ["op", "lease"]) if (columns.has(column)) await d.execute(`ALTER TABLE repos DROP COLUMN ${column}`);

  await d.execute("DROP TABLE IF EXISTS counters");
}

export const STATE_OF = { create: "creating", fork: "forking" } as const satisfies Record<Kind, "creating" | "forking">;
export const isMaking = (row: RepoRow) => row.state !== "ready";
export const isFork = (row: RepoRow) => row.state === "forking";

/** The row becomes a tombstone, and its tokens go: the name is free, and the incarnation is the host's to destroy. */
export async function tombstone(tx: Sql, row: RepoRow): Promise<void> {
  await tx.execute("INSERT OR IGNORE INTO doomed (id, name) VALUES (?, ?)", row.id, row.name);
  await tx.execute("DELETE FROM repos WHERE id = ?", row.id);
  await deleteTokens(tx, row.id);
}
