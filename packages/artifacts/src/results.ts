// The shapes Cloudflare's binding returns, from a namespace's rows.
import type { ListResult, RepoRow } from "./namespace.js";
import type { TokenResult } from "./tokens.js";

/** `create()` and `fork()`: the repo, its remote and a first token (a day's: listTokens gives its expiry). */
export function createResult(row: RepoRow, token: TokenResult, remote: string) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    defaultBranch: row.default_branch,
    remote,
    token: token.plaintext,
  };
}

/** A repo as `list()` gives it: its info without the remote. */
function listedInfo(row: RepoRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    defaultBranch: row.default_branch,
    readOnly: row.read_only === 1,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastPushAt: row.last_push_at,
  };
}

/** `info()`: the repo as the namespace knows it (when a push last moved it included), and its remote. */
export function repoInfo(row: RepoRow, remote: string) {
  return { ...listedInfo(row), remote };
}

export interface ListedRepos {
  repos: ReturnType<typeof listedInfo>[];
  total: number;
  cursor?: string;
}

/** `list()`: a page of repos, from their rows alone: no repo is woken. */
export function listResult(page: ListResult): ListedRepos {
  const result: ListedRepos = {
    repos: page.repos.map(listedInfo),
    total: page.total,
  };

  if (page.cursor !== undefined) result.cursor = page.cursor;

  return result;
}
