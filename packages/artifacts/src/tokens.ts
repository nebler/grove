import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "grove-store";
import type { Access } from "grove-git";
import type { Scope } from "./input.js";

export interface TokenResult {
  id: string;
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

type TokenRow = { id: string; scope: Scope; created_at: string; expires_at: number; revoked: number };

export const KEEP_ENDED_MS = 30 * 86_400_000;

export const TOKENS_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS tokens_repo_created ON tokens (repo_id, created_at, id)",
];

const TOKEN_PREFIX = "art_v1_";
const TOKEN_RANDOM_BYTES = 30;
const TOKEN_ID_BYTES = 12;

export const hashToken = (s: string) => createHash("sha256").update(s).digest("hex");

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

export async function revokeToken(d: Sql, repoId: string, tokenOrId: string): Promise<boolean> {
  const revoked = await d.execute("UPDATE tokens SET revoked = ? WHERE repo_id = ? AND revoked = 0 AND (id = ? OR hash = ?) RETURNING id", Date.now(), repoId, tokenOrId, hashToken(tokenOrId));

  return revoked.length > 0;
}

export type TokenGrant = { token_scope: Scope | null; token_expires_at: number | null; token_revoked: number | null };

export const TOKEN_GRANT_OF_REPO =
  "SELECT repos.*, tokens.scope AS token_scope, tokens.expires_at AS token_expires_at, tokens.revoked AS token_revoked FROM repos LEFT JOIN tokens ON tokens.repo_id = repos.id AND tokens.hash = ? WHERE repos.name = ?";

export function grantedAccess(t: TokenGrant, readOnly: boolean): Access | null {
  if (t.token_scope === null || t.token_expires_at === null || t.token_revoked || t.token_expires_at < Date.now()) return null;

  return { read: true, write: t.token_scope === "write" && !readOnly };
}

export async function deleteTokens(d: Sql, repoId: string) {
  await d.execute("DELETE FROM tokens WHERE repo_id = ?", repoId);
}
