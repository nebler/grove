// The shapes Cloudflare's binding returns, from a namespace's rows.
import type { ListResult, RepoRow } from "./namespace.js";
import type { TokenResult } from "./tokens.js";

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

/** A repo as `list()` gives it: its info without the remote. */
function listedInfo(row: RepoRow, lastPushAt: string | null) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    defaultBranch: row.default_branch,
    readOnly: row.read_only === 1,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastPushAt,
  };
}

/** `info()`: the repo as the namespace knows it, its remote, and when a push last moved it. */
export function repoInfo(row: RepoRow, remote: string, lastPushAt: string | null) {
  return { ...listedInfo(row, lastPushAt), remote };
}

export interface ListedRepos {
  repos: ReturnType<typeof listedInfo>[];
  total: number;
  cursor?: string;
}

/** `list()`: a page of repos, with `lastPushAt[i]` the time of `page.repos[i]`'s last push. */
export function listResult(page: ListResult, lastPushAt: (string | null)[]): ListedRepos {
  const result: ListedRepos = {
    repos: page.repos.map((r, i) => listedInfo(r, lastPushAt[i] ?? null)),
    total: page.total,
  };

  if (page.cursor !== undefined) result.cursor = page.cursor;

  return result;
}
