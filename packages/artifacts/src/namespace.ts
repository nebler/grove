import { randomBytes } from "node:crypto";
import type { Sql } from "grove-store";
import type { Access } from "grove-store/git";
import { fail } from "./errors.js";
import { type Scope, checkName } from "./input.js";
import { type Intent, type Kind, type Operation, type RepoRow, STATE_OF, isFork, isMaking, migrate, tombstone } from "./repos.js";
import { type TokenInfo, type TokenResult, issueToken, listTokens, revokeToken, tokenAccess } from "./tokens.js";

export type { Intent, Kind, Operation, RepoRow, RepoState } from "./repos.js";

export type { TokenInfo, TokenResult } from "./tokens.js";

const INCARNATION_ID_BYTES = 16;
const DEFAULT_INITIAL_TOKEN_TTL_SECONDS = 86_400;

const randomHex = (bytes: number) => randomBytes(bytes).toString("hex");
const nowIso = () => new Date().toISOString();

export interface ListResult {
  repos: RepoRow[];
  total: number;
  cursor?: string;
}

const throwMakeInProgress = (row: RepoRow): never =>
  isFork(row) ? fail("FORK_IN_PROGRESS", `repo ${row.name} is still being forked`) : fail("CREATE_IN_PROGRESS", `repo ${row.name} is still being created`);

export type AbandonOutcome = "destroy" | "already-ready";

export const LEASE_MS = 60_000;

export class Namespace {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  migrate(): Promise<void> {
    return migrate(this.#sql);
  }

  async #row(d: Sql, name: string): Promise<RepoRow | undefined> {
    const [row] = await d.execute<RepoRow>("SELECT * FROM repos WHERE name = ?", name);

    return row;
  }

  async begin(name: string, kind: Kind, intent: Intent): Promise<Operation> {
    checkName(name);

    return this.#sql.transaction(async (tx) => {
      const row = await this.#row(tx, name);

      if (row && !isMaking(row)) fail("ALREADY_EXISTS", `repo ${name} already exists`);

      if (row && row.lease_until > Date.now()) fail(kind === "fork" && isFork(row) ? "FORK_IN_PROGRESS" : "ALREADY_EXISTS", `repo ${name} is being made`);

      if (row) await tombstone(tx, row);

      const id = randomHex(INCARNATION_ID_BYTES);

      await tx.execute(
        `INSERT INTO repos (name, id, state, description, default_branch, read_only, source, source_id, branch_only, created_at, updated_at, lease_until)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        name, id, STATE_OF[kind], intent.description, intent.defaultBranch, intent.readOnly ? 1 : 0, intent.fork?.source ?? null,
        intent.fork?.sourceId ?? null, intent.fork?.defaultBranchOnly ? 1 : 0, nowIso(), nowIso(), Date.now() + LEASE_MS);

      return row ? { name, id, replaced: row.id } : { name, id };
    });
  }

  async #updateIfLeaseHeld(d: Sql, o: Operation, set: string, ...params: (string | number)[]): Promise<boolean> {
    const rows = await d.execute(`UPDATE repos SET ${set}, updated_at = ? WHERE id = ? AND state <> 'ready' AND lease_until > ? RETURNING id`,
      ...params, nowIso(), o.id, Date.now());

    return rows.length > 0;
  }

  #throwLeaseLost(o: Operation): never {
    fail("INTERNAL_ERROR", `making repo ${o.name} lost its lease, or was replaced by a retry or a delete`);
  }

  async renew(o: Operation): Promise<void> {
    if (!(await this.#updateIfLeaseHeld(this.#sql, o, "lease_until = ?", Date.now() + LEASE_MS))) this.#throwLeaseLost(o);
  }

  async finish(o: Operation): Promise<{ repo: RepoRow; token: TokenResult }> {
    return this.#sql.transaction(async (tx) => {
      const [row] = await tx.execute<RepoRow>("SELECT * FROM repos WHERE id = ?", o.id);
      const source = row?.source_id;

      if (source && !(await tx.execute("SELECT 1 FROM repos WHERE id = ? AND state = 'ready'", source)).length) fail("NOT_FOUND", `repo ${o.name}: its source was deleted`);

      if (!(await this.#updateIfLeaseHeld(tx, o, "state = 'ready', lease_until = 0"))) this.#throwLeaseLost(o);

      return { repo: await this.#mustRow(tx, o.name), token: await issueToken(tx, o.id, "write", DEFAULT_INITIAL_TOKEN_TTL_SECONDS) };
    });
  }

  async #mustRow(d: Sql, name: string): Promise<RepoRow> {
    const row = await this.#row(d, name);

    if (!row) throw new Error(`repo ${name} has no row`);

    return row;
  }

  async abandon(o: Operation): Promise<AbandonOutcome> {
    return this.#sql.transaction(async (tx) => {
      const [row] = await tx.execute<RepoRow>("SELECT * FROM repos WHERE id = ?", o.id);

      if (row?.state === "ready") return "already-ready";

      if (row) await tombstone(tx, row);
      else await tx.execute("INSERT OR IGNORE INTO doomed (id, name) VALUES (?, ?)", o.id, o.name);

      return "destroy";
    });
  }

  async abandonMakes(): Promise<void> {
    await this.#sql.transaction((tx) => this.#abandonLapsed(tx, Number.MAX_SAFE_INTEGER));
  }

  async #abandonLapsed(tx: Sql, until: number): Promise<void> {
    for (const row of await tx.execute<RepoRow>("SELECT * FROM repos WHERE state <> 'ready' AND lease_until <= ?", until)) await tombstone(tx, row);
  }

  async get(name: string, id?: string): Promise<RepoRow> {
    const row = await this.#row(this.#sql, name);

    if (row && id !== undefined && row.id !== id) fail("NOT_FOUND", `repo ${name} not found`);

    if (row && isMaking(row) && row.lease_until > Date.now()) throwMakeInProgress(row);

    if (row?.state !== "ready") fail("NOT_FOUND", `repo ${name} not found`);

    return row;
  }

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

  async beginDelete(name: string): Promise<string | null> {
    return this.#sql.transaction(async (tx) => {
      const row = await this.#row(tx, name);

      if (!row) return null;

      if (isMaking(row) && row.lease_until > Date.now()) throwMakeInProgress(row);

      await tombstone(tx, row);

      return row.id;
    });
  }

  async pushed(id: string, at: string): Promise<void> {
    await this.#sql.execute("UPDATE repos SET last_push_at = ? WHERE id = ? AND (last_push_at IS NULL OR last_push_at < ?)", at, id, at);
  }

  async finishDelete(id: string): Promise<void> {
    await this.#sql.execute("DELETE FROM doomed WHERE id = ?", id);
  }

  async doomed(): Promise<string[]> {
    return this.#sql.transaction(async (tx) => {
      await this.#abandonLapsed(tx, Date.now());

      return (await tx.execute<{ id: string }>("SELECT id FROM doomed ORDER BY id")).map((r) => r.id);
    });
  }

  async createToken(name: string, scope: Scope, ttl: number, id?: string): Promise<TokenResult> {
    return issueToken(this.#sql, (await this.get(name, id)).id, scope, ttl);
  }

  async listTokens(name: string, id?: string): Promise<{ tokens: TokenInfo[]; total: number }> {
    const tokens = await listTokens(this.#sql, (await this.get(name, id)).id);

    return { tokens, total: tokens.length };
  }

  async revokeToken(name: string, tokenOrId: string, id?: string): Promise<boolean> {
    return revokeToken(this.#sql, (await this.get(name, id)).id, tokenOrId);
  }

  async checkToken(id: string, token: string): Promise<Access | null> {
    const [row] = await this.#sql.execute<RepoRow>("SELECT * FROM repos WHERE id = ? AND state = 'ready'", id);

    return row ? tokenAccess(this.#sql, id, token, row.read_only === 1) : null;
  }

  async gitAccess(name: string, token: string): Promise<{ id: string; access: Access } | null> {
    const row = await this.#row(this.#sql, name);

    if (row?.state !== "ready") return null;

    const access = await tokenAccess(this.#sql, row.id, token, row.read_only === 1);

    return access ? { id: row.id, access } : null;
  }
}
