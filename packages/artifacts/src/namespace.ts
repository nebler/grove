// One Artifacts namespace in one SQL database: its repos, their lifecycle, and their tokens.
// A repo being made or deleted has a row saying so before anything else happens, so a crash at
// any step leaves a row a retry (or a restart, for deletes) finishes.
import { createHash, randomBytes } from "node:crypto";
import type { Access, Sql } from "grove-store";
import { fail } from "./errors.js";
import { type Scope, checkName } from "./input.js";

export type RepoState = "creating" | "forking" | "copying" | "ready" | "deleting";

export type RepoRow = {
  name: string;
  id: string;
  state: RepoState;
  description: string | null;
  default_branch: string;
  read_only: number;
  /** Where a fork or copy came from: `artifacts:<namespace>/<repo>`. */
  source: string | null;
  created_at: string;
  updated_at: string;
};

/** How a repo comes to be: made empty, or forked (by the host, or as a copy when it refuses). */
export type Kind = "create" | "fork";

const STATE_OF = { create: "creating", fork: "forking" } as const satisfies Record<Kind, RepoState>;

export interface Intent {
  description: string | null;
  defaultBranch: string;
  readOnly: boolean;
  source: string | null;
}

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

export interface ListResult {
  repos: RepoRow[];
  total: number;
  cursor?: string;
}

type TokenRow = { id: string; scope: Scope; created_at: string; expires_at: number; revoked: number };

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, id TEXT NOT NULL, state TEXT NOT NULL, description TEXT, default_branch TEXT NOT NULL, read_only INTEGER NOT NULL, source TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, repo TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)",
];

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();
const inProgress = (state: RepoState) => state === "creating" || state === "forking" || state === "copying";

export class Namespace {
  readonly #sql: Sql;
  // Names this process is making right now. A second make of one is FORK_IN_PROGRESS at once,
  // before either reads its row; a crash empties it, and a retry then resumes from the row.
  readonly #making = new Set<string>();

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async migrate(): Promise<void> {
    for (const statement of SCHEMA) await this.#sql.execute(statement);
  }

  async #row(name: string): Promise<RepoRow | undefined> {
    const [row] = await this.#sql.execute<RepoRow>("SELECT * FROM repos WHERE name = ?", name);

    return row;
  }

  /**
   * Records that `name` is being made, before the host makes it. A retry of the same kind finds
   * its own row and goes on from it (a fork that became a copy resumes the copy).
   */
  async begin(name: string, kind: Kind, intent: Intent): Promise<RepoRow> {
    checkName(name);

    if (this.#making.has(name)) fail("FORK_IN_PROGRESS", `repo ${name} is being made`);

    this.#making.add(name);

    try {
      return await this.#begin(name, kind, intent);
    } catch (e) {
      this.#making.delete(name);
      throw e;
    }
  }

  async #begin(name: string, kind: Kind, intent: Intent): Promise<RepoRow> {
    const row = await this.#row(name);
    const state = STATE_OF[kind];

    if (!row) {
      await this.#sql.execute(
        "INSERT INTO repos (name, id, state, description, default_branch, read_only, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        name, randomBytes(16).toString("hex"), state, intent.description, intent.defaultBranch, intent.readOnly ? 1 : 0, intent.source, now(), now());

      return this.#mustRow(name);
    }

    if (row.state !== state && !(kind === "fork" && row.state === "copying")) {
      if (row.state === "forking" || row.state === "copying") fail("FORK_IN_PROGRESS", `repo ${name} is being forked`);

      fail("ALREADY_EXISTS", `repo ${name} already exists`);
    }

    return row;
  }

  /** A fork the host refused (too deep) becomes a copy; its row says so before the copy starts. */
  async becomeCopy(name: string): Promise<void> {
    await this.#sql.execute("UPDATE repos SET state = 'copying', updated_at = ? WHERE name = ? AND state = 'forking'", now(), name);
  }

  async #mustRow(name: string): Promise<RepoRow> {
    const row = await this.#row(name);

    if (!row) throw new Error(`repo ${name} has no row`);

    return row;
  }

  /** The host made the repo: it's ready, with a first write token. */
  async finish(name: string): Promise<{ repo: RepoRow; token: TokenResult }> {
    try {
      await this.#sql.execute("UPDATE repos SET state = 'ready', updated_at = ? WHERE name = ?", now(), name);

      return { repo: await this.#mustRow(name), token: await this.#token(name, "write", 86_400) };
    } finally {
      this.#making.delete(name);
    }
  }

  /** The host couldn't make it this time; the row stays for a retry. */
  async abandon(name: string): Promise<void> {
    this.#making.delete(name);
  }

  /** A ready repo, or NOT_FOUND / FORK_IN_PROGRESS. */
  async get(name: string): Promise<RepoRow> {
    const row = await this.#row(name);

    if (row?.state === "forking" || row?.state === "copying") fail("FORK_IN_PROGRESS", `repo ${name} is still being forked`);

    if (!row || row.state !== "ready") fail("NOT_FOUND", `repo ${name} not found`);

    return row;
  }

  /** Ready repos in name order, `limit` at a time; `cursor` continues a listing. */
  async list(opts: { limit: number; cursor: string | null }): Promise<ListResult> {
    const after = opts.cursor ? Buffer.from(opts.cursor, "base64url").toString() : "";
    const rows = await this.#sql.execute<RepoRow>("SELECT * FROM repos WHERE state = 'ready' AND name > ? ORDER BY name LIMIT ?", after, opts.limit + 1);
    const [count] = await this.#sql.execute<{ n: number }>("SELECT count(*) AS n FROM repos WHERE state = 'ready'");
    const repos = rows.slice(0, opts.limit);
    const last = repos.at(-1);
    const result: ListResult = { repos, total: count?.n ?? 0 };

    if (rows.length > opts.limit && last) result.cursor = Buffer.from(last.name).toString("base64url");

    return result;
  }

  /** Tombstones a repo before the host destroys it; false if there is none. */
  async beginDelete(name: string): Promise<boolean> {
    if (!(await this.#row(name))) return false;

    await this.#sql.execute("UPDATE repos SET state = 'deleting', updated_at = ? WHERE name = ?", now(), name);

    return true;
  }

  async finishDelete(name: string): Promise<void> {
    await this.#sql.transaction(async (tx) => {
      await tx.execute("DELETE FROM repos WHERE name = ?", name);
      await tx.execute("DELETE FROM tokens WHERE repo = ?", name);
    });
  }

  /** Repos a crash left half-made or half-deleted. */
  async pending(): Promise<RepoRow[]> {
    const rows = await this.#sql.execute<RepoRow>("SELECT * FROM repos WHERE state <> 'ready' ORDER BY name");

    return rows.filter((r) => r.state === "deleting" || inProgress(r.state));
  }

  async #token(repo: string, scope: Scope, ttl: number): Promise<TokenResult> {
    const plaintext = `art_v1_${randomBytes(30).toString("base64url")}`;
    const id = randomBytes(12).toString("hex");
    const expiresAt = Date.now() + ttl * 1000;

    await this.#sql.execute("INSERT INTO tokens (id, repo, hash, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", id, repo, sha256(plaintext), scope, now(), expiresAt);

    return { id, plaintext, scope, expiresAt: new Date(expiresAt).toISOString() };
  }

  async createToken(repo: string, scope: Scope, ttl: number): Promise<TokenResult> {
    await this.get(repo);

    return this.#token(repo, scope, ttl);
  }

  async listTokens(repo: string): Promise<{ tokens: TokenInfo[]; total: number }> {
    const rows = await this.#sql.execute<TokenRow>("SELECT id, scope, created_at, expires_at, revoked FROM tokens WHERE repo = ? ORDER BY created_at, id", repo);

    const tokens = rows.map((t): TokenInfo => ({
      id: t.id,
      scope: t.scope,
      createdAt: t.created_at,
      expiresAt: new Date(t.expires_at).toISOString(),
      state: t.revoked ? "revoked" : t.expires_at < Date.now() ? "expired" : "active",
    }));

    return { tokens, total: tokens.length };
  }

  /** Revokes a token of `repo`, named by its id or by itself. */
  async revokeToken(repo: string, tokenOrId: string): Promise<boolean> {
    const before = await this.#sql.execute("SELECT 1 FROM tokens WHERE repo = ? AND revoked = 0 AND (id = ? OR hash = ?)", repo, tokenOrId, sha256(tokenOrId));

    await this.#sql.execute("UPDATE tokens SET revoked = 1 WHERE repo = ? AND revoked = 0 AND (id = ? OR hash = ?)", repo, tokenOrId, sha256(tokenOrId));

    return before.length > 0;
  }

  /** What `token` allows on `repo`: the git route's check. Null for no token of a ready repo. */
  async checkToken(repo: string, token: string): Promise<Access | null> {
    const row = await this.#row(repo);

    if (row?.state !== "ready") return null;

    const [t] = await this.#sql.execute<TokenRow>("SELECT id, scope, created_at, expires_at, revoked FROM tokens WHERE hash = ? AND repo = ?", sha256(token), repo);

    if (!t || t.revoked || t.expires_at < Date.now()) return null;

    return { read: true, write: t.scope === "write" && row.read_only === 0 };
  }
}
