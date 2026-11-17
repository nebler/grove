// One Artifacts namespace in one SQL database: its repos, the operations that make and delete
// them, and their tokens.
//
// A repo's incarnation is its id: random, never reused, and what a host addresses its database
// by. Making a repo is an operation, recorded before the host does anything: its id, all the
// caller asked for, and a lease its runner renews while it works. While the lease holds, other
// requests for the name are refused. Once it lapses (the make failed, or its runner died) the
// make holds no name: the same request resumes it, any other replaces it (the old incarnation
// becomes a tombstone), and get and list don't show it. Each step is conditional on the
// operation and the lease, and each host write on the runner's fence (Operation.fence). Deleting
// turns the row into a tombstone (`doomed`, by id) before the host destroys anything.
import { randomBytes } from "node:crypto";
import type { Access, Sql } from "grove-store";
import { fail } from "./errors.js";
import { type Scope, checkName } from "./input.js";
import { type Intent, type Kind, type Operation, type RepoRow, STATE_OF, intentOf, isFork, isMaking, migrate, nextFence, operationOf, sameIntent, tombstone } from "./repos.js";
import { type TokenInfo, type TokenResult, issueToken, listTokens, revokeToken, tokenAccess } from "./tokens.js";

export type { Intent, Kind, Operation, RepoRow, RepoState } from "./repos.js";

export type { TokenInfo, TokenResult } from "./tokens.js";

const random = (bytes: number) => randomBytes(bytes).toString("hex");
const now = () => new Date().toISOString();

export interface ListResult {
  repos: RepoRow[];
  total: number;
  cursor?: string;
}

/** How long a runner holds a make without renewing it before a retry may take it over. */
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

  /**
   * Records that `name` is being made, before the host makes it, or takes over a make whose lease
   * lapsed: the same request's resumes, with what was recorded; another's is replaced, and the
   * operation names the incarnation it replaced (`replaced`), for the caller to destroy.
   */
  async begin(name: string, kind: Kind, intent: Intent): Promise<Operation> {
    checkName(name);

    return this.#sql.transaction(async (tx) => {
      const row = await this.#row(tx, name);
      const same = row !== undefined && (kind === "fork") === isFork(row) && sameIntent(intentOf(row), intent);

      if (row && isMaking(row) && row.lease_until <= Date.now() && !same) {
        await tombstone(tx, row);

        return { ...(await this.#insert(tx, name, kind, intent)), replaced: row.id };
      }

      if (!row) return this.#insert(tx, name, kind, intent);

      if (!isMaking(row) || !same) fail("ALREADY_EXISTS", `repo ${name} already exists`);

      if (row.lease_until > Date.now()) fail(kind === "fork" ? "FORK_IN_PROGRESS" : "ALREADY_EXISTS", `repo ${name} is being made`);

      const lease = random(16);

      await tx.execute("UPDATE repos SET lease = ?, lease_until = ?, updated_at = ? WHERE name = ?", lease, Date.now() + LEASE_MS, now(), name);

      return operationOf({ ...row, lease }, await nextFence(tx));
    });
  }

  async #insert(tx: Sql, name: string, kind: Kind, intent: Intent): Promise<Operation> {
    await tx.execute(
      `INSERT INTO repos (name, id, state, description, default_branch, read_only, source, source_id, branch_only, created_at, updated_at, op, lease, lease_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      name, random(16), STATE_OF[kind], intent.description, intent.defaultBranch, intent.readOnly ? 1 : 0, intent.fork?.source ?? null,
      intent.fork?.sourceId ?? null, intent.fork?.defaultBranchOnly ? 1 : 0, now(), now(), random(16), random(16), Date.now() + LEASE_MS);

    return operationOf(await this.#mustRow(tx, name), await nextFence(tx));
  }

  async #mustRow(d: Sql, name: string): Promise<RepoRow> {
    const row = await this.#row(d, name);

    if (!row) throw new Error(`repo ${name} has no row`);

    return row;
  }

  /** Runs `set` on the operation's row if its runner holds it (`held`: and its lease hasn't lapsed); false if not. */
  async #step(d: Sql, o: Operation, held: boolean, set: string, ...params: (string | number)[]): Promise<boolean> {
    const rows = await d.execute(`UPDATE repos SET ${set}, updated_at = ? WHERE name = ? AND id = ? AND op = ? AND lease = ?${held ? " AND lease_until > ?" : ""} RETURNING id`,
      ...params, now(), o.name, o.id, o.op, o.lease, ...(held ? [Date.now()] : []));

    return rows.length > 0;
  }

  #lost(o: Operation): never {
    fail("INTERNAL_ERROR", `making repo ${o.name} lost its lease, or was taken over by a retry or a delete`);
  }

  /** Keeps the lease while the work goes on. */
  async renew(o: Operation): Promise<void> {
    if (!(await this.#step(this.#sql, o, true, "lease_until = ?", Date.now() + LEASE_MS))) this.#lost(o);
  }

  /** A fork the host refused (too deep) becomes a copy; its row says so before the copy starts. */
  async becomeCopy(o: Operation): Promise<void> {
    if (!(await this.#step(this.#sql, o, true, "state = 'copying', lease_until = ?", Date.now() + LEASE_MS))) this.#lost(o);
  }

  /** The host made the repo: it's ready, with a first write token. A fork whose source was deleted meanwhile is NOT_FOUND. */
  async finish(o: Operation): Promise<{ repo: RepoRow; token: TokenResult }> {
    return this.#sql.transaction(async (tx) => {
      const source = o.intent.fork?.sourceId;

      // OpenOrange empties a deleted repo in place: a copy of it would have copied nothing.
      if (source && !(await tx.execute("SELECT 1 FROM repos WHERE id = ? AND state = 'ready'", source)).length) fail("NOT_FOUND", `repo ${o.name}: its source was deleted`);

      if (!(await this.#step(tx, o, true, "state = 'ready', op = NULL, lease = NULL, lease_until = 0"))) this.#lost(o);

      return { repo: await this.#mustRow(tx, o.name), token: await issueToken(tx, o.id, "write", 86_400) };
    });
  }

  /**
   * The runner stops: a failure, or the operation was taken over. A held lease is released, so a
   * retry resumes at once. True when the incarnation no longer has a row (a delete took it over):
   * then it is doomed, and the caller destroys what it made of it.
   */
  async abandon(o: Operation): Promise<boolean> {
    return this.#sql.transaction(async (tx) => {
      if (await this.#step(tx, o, false, "lease = NULL, lease_until = 0")) return false;

      if ((await tx.execute("SELECT 1 FROM repos WHERE id = ?", o.id)).length) return false;

      await tx.execute("INSERT OR IGNORE INTO doomed (id, name) VALUES (?, ?)", o.id, o.name);

      return true;
    });
  }

  /** For a host whose runners all died with it (Rivet's namespace actor restarting): every make can be taken over now. */
  async releaseLeases(): Promise<void> {
    await this.#sql.execute("UPDATE repos SET lease = NULL, lease_until = 0 WHERE state <> 'ready'");
  }

  /**
   * A ready repo; FORK_IN_PROGRESS for a fork whose runner holds it; else NOT_FOUND. With `id`,
   * only that incarnation: a handle read before a delete never reaches a later repo of the name.
   */
  async get(name: string, id?: string): Promise<RepoRow> {
    const row = await this.#row(this.#sql, name);

    if (row && id !== undefined && row.id !== id) fail("NOT_FOUND", `repo ${name} not found`);

    if (row && isFork(row) && row.lease_until > Date.now()) fail("FORK_IN_PROGRESS", `repo ${name} is still being forked`);

    if (row?.state !== "ready") fail("NOT_FOUND", `repo ${name} not found`);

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

  /**
   * Turns a repo into a tombstone, with its tokens gone, before the host destroys it; the
   * incarnation's id to destroy, or null if there is no such repo. A make whose runner still
   * holds it is FORK_IN_PROGRESS: a delete never overtakes one.
   */
  async beginDelete(name: string): Promise<string | null> {
    return this.#sql.transaction(async (tx) => {
      const row = await this.#row(tx, name);

      if (!row) return null;

      if (isMaking(row) && row.lease_until > Date.now()) fail("FORK_IN_PROGRESS", `repo ${name} is being made`);

      await tombstone(tx, row);

      return row.id;
    });
  }

  /** A push moved a ref of the incarnation `id` at `at` (an ISO date): what list and get show as lastPushAt. */
  async pushed(id: string, at: string): Promise<void> {
    await this.#sql.execute("UPDATE repos SET last_push_at = ? WHERE id = ? AND (last_push_at IS NULL OR last_push_at < ?)", at, id, at);
  }

  /** The host destroyed the incarnation. */
  async finishDelete(id: string): Promise<void> {
    await this.#sql.execute("DELETE FROM doomed WHERE id = ?", id);
  }

  /** Incarnations a delete began destroying and a crash may have stopped. */
  async doomed(): Promise<string[]> {
    return (await this.#sql.execute<{ id: string }>("SELECT id FROM doomed ORDER BY id")).map((r) => r.id);
  }

  /** A new token for `name` (only the incarnation `id`, if given, as for `get`). */
  async createToken(name: string, scope: Scope, ttl: number, id?: string): Promise<TokenResult> {
    return issueToken(this.#sql, (await this.get(name, id)).id, scope, ttl);
  }

  async listTokens(name: string, id?: string): Promise<{ tokens: TokenInfo[]; total: number }> {
    const tokens = await listTokens(this.#sql, (await this.get(name, id)).id);

    return { tokens, total: tokens.length };
  }

  /** Revokes a token of `name`, named by its id or by itself. */
  async revokeToken(name: string, tokenOrId: string, id?: string): Promise<boolean> {
    return revokeToken(this.#sql, (await this.get(name, id)).id, tokenOrId);
  }

  /** What `token` allows on the incarnation `id`: a repo host's check. Null unless it is ready. */
  async checkToken(id: string, token: string): Promise<Access | null> {
    const [row] = await this.#sql.execute<RepoRow>("SELECT * FROM repos WHERE id = ? AND state = 'ready'", id);

    return row ? tokenAccess(this.#sql, id, token, row.read_only === 1) : null;
  }

  /** The git route's check by name: the ready repo's incarnation and what `token` allows on it. */
  async gitAccess(name: string, token: string): Promise<{ id: string; access: Access } | null> {
    const row = await this.#row(this.#sql, name);

    if (row?.state !== "ready") return null;

    const access = await tokenAccess(this.#sql, row.id, token, row.read_only === 1);

    return access ? { id: row.id, access } : null;
  }
}
