import type { Sql } from "grove-store";
import { TOKENS_SCHEMA, deleteTokens } from "./tokens.js";

export type RepoState = "creating" | "forking" | "ready";

export type RepoRow = {
  name: string;
  id: string;
  state: RepoState;
  description: string | null;
  default_branch: string;
  read_only: number;
  source: string | null;
  source_id: string | null;
  branch_only: number;
  created_at: string;
  updated_at: string;
  lease_until: number;
  last_push_at: string | null;
};

export type Kind = "create" | "fork";

export interface Intent {
  description: string | null;
  defaultBranch: string;
  readOnly: boolean;
  fork: { source: string; sourceId: string; defaultBranchOnly: boolean } | null;
}

export interface Operation {
  name: string;
  id: string;
  replaced?: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, description TEXT,
    default_branch TEXT NOT NULL, read_only INTEGER NOT NULL, source TEXT, source_id TEXT, branch_only INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, last_push_at TEXT)`,
  ...TOKENS_SCHEMA,
  "CREATE TABLE IF NOT EXISTS doomed (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
];

export async function migrate(d: Sql): Promise<void> {
  for (const statement of SCHEMA) await d.execute(statement);

  const columns = new Set((await d.execute<{ name: string }>("PRAGMA table_info(repos)")).map((c) => c.name));

  if (!columns.has("last_push_at")) await d.execute("ALTER TABLE repos ADD COLUMN last_push_at TEXT");

  for (const column of ["op", "lease"]) if (columns.has(column)) await d.execute(`ALTER TABLE repos DROP COLUMN ${column}`);

  await d.execute("DROP TABLE IF EXISTS counters");
}

export const STATE_OF = { create: "creating", fork: "forking" } as const satisfies Record<Kind, "creating" | "forking">;
export const isMaking = (row: RepoRow) => row.state !== "ready";
export const isFork = (row: RepoRow) => row.state === "forking";

export async function tombstone(tx: Sql, row: RepoRow): Promise<void> {
  await tx.execute("INSERT OR IGNORE INTO doomed (id, name) VALUES (?, ?)", row.id, row.name);
  await tx.execute("DELETE FROM repos WHERE id = ?", row.id);
  await deleteTokens(tx, row.id);
}
