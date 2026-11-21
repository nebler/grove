// A repo's tokens: only their hashes are kept, and each belongs to one incarnation of a repo
// (its id), so a token of a deleted repo never opens one made later under the same name.
import { createHash, randomBytes } from "node:crypto";
import type { Access, Sql } from "grove-store";
import type { Scope } from "./input.js";

export interface TokenResult {
  id: string;
  /** The token itself; only its hash is kept. */
  plaintext: string;
  scope: Scope;
  expiresAt: string;
}

export interface TokenInfo {
  id: string;
  scope: Scope;
  createdAt: string;
  expiresAt: string;
  state: "active" | "expired" | "revoked";
}

// revoked: 0, or when it was revoked (ms).
type TokenRow = { id: string; scope: Scope; created_at: string; expires_at: number; revoked: number };

/** How long a token that expired or was revoked is still listed (as such) before it is deleted. */
export const KEEP_ENDED_MS = 30 * 86_400_000;

export const TOKENS_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS tokens_repo_created ON tokens (repo_id, created_at, id)",
];

const TOKEN_PREFIX = "art_v1_";
const TOKEN_RANDOM_BYTES = 30;
const TOKEN_ID_BYTES = 12;

const hashToken = (s: string) => createHash("sha256").update(s).digest("hex");

/** Issues a token; the repo's tokens that ended over KEEP_ENDED_MS ago go, so the table doesn't grow with every one issued. */
export async function issueToken(d: Sql, repoId: string, scope: Scope, ttl: number): Promise<TokenResult> {
  const pruneBeforeMs = Date.now() - KEEP_ENDED_MS;

  await d.execute("DELETE FROM tokens WHERE repo_id = ? AND (expires_at < ? OR (revoked > 0 AND revoked < ?))", repoId, pruneBeforeMs, pruneBeforeMs);

  const plaintext = `${TOKEN_PREFIX}${randomBytes(TOKEN_RANDOM_BYTES).toString("base64url")}`;
  const id = randomBytes(TOKEN_ID_BYTES).toString("hex");
  const expiresAt = Date.now() + ttl * 1000;

  await d.execute("INSERT INTO tokens (id, repo_id, hash, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, repoId, hashToken(plaintext), scope, new Date().toISOString(), expiresAt);

  return { id, plaintext, scope, expiresAt: new Date(expiresAt).toISOString() };
}

export async function listTokens(d: Sql, repoId: string): Promise<TokenInfo[]> {
  const rows = await d.execute<TokenRow>("SELECT id, scope, created_at, expires_at, revoked FROM tokens WHERE repo_id = ? ORDER BY created_at, id", repoId);

  return rows.map((t): TokenInfo => ({
    id: t.id,
    scope: t.scope,
    createdAt: t.created_at,
    expiresAt: new Date(t.expires_at).toISOString(),
    state: t.revoked ? "revoked" : t.expires_at < Date.now() ? "expired" : "active",
  }));
}

/** Revokes a token named by its id or by itself; false if none matched that wasn't revoked already (an expired one still can be). */
export async function revokeToken(d: Sql, repoId: string, tokenOrId: string): Promise<boolean> {
  const revoked = await d.execute("UPDATE tokens SET revoked = ? WHERE repo_id = ? AND revoked = 0 AND (id = ? OR hash = ?) RETURNING id", Date.now(), repoId, tokenOrId, hashToken(tokenOrId));

  return revoked.length > 0;
}

/** What `token` allows on the repo `repoId`, which the caller found ready; null for none. */
export async function tokenAccess(d: Sql, repoId: string, token: string, readOnly: boolean): Promise<Access | null> {
  const [t] = await d.execute<TokenRow>("SELECT id, scope, created_at, expires_at, revoked FROM tokens WHERE hash = ? AND repo_id = ?", hashToken(token), repoId);

  if (!t || t.revoked || t.expires_at < Date.now()) return null;

  return { read: true, write: t.scope === "write" && !readOnly };
}

export async function deleteTokens(d: Sql, repoId: string) {
  await d.execute("DELETE FROM tokens WHERE repo_id = ?", repoId);
}
