// The shapes Cloudflare's binding returns, from a namespace's rows.
import type { RepoRow, TokenResult } from "./namespace.js";

/** `create()` and `fork()`: the repo, its remote and a first token. */
export function createResult(row: RepoRow, token: TokenResult, remote: string) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    defaultBranch: row.default_branch,
    remote,
    token: token.plaintext,
    tokenExpiresAt: token.expiresAt,
  };
}

/** `info()`: the repo as the namespace knows it, and when a push last moved it. */
export function repoInfo(row: RepoRow, remote: string, lastPushAt: string | null) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    defaultBranch: row.default_branch,
    readOnly: row.read_only === 1,
    remote,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastPushAt,
  };
}
