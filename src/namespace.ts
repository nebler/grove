// One namespace = one Rivet actor: the list of repos, their lifecycle, and tokens.
// The API is shaped like Cloudflare Artifacts' Workers binding.
import { createHash, randomBytes } from "node:crypto";
import { type ActorContextOf, RivetError, UserError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { fail } from "./errors.ts";
import { type CreateOpts, type ForkInput, type ListOpts, checkName, createOpts, forkOpts, listLimit, ttlSeconds } from "./input.ts";
import type { registry } from "./server.ts";
import type { Sql } from "./sql.ts";

const PUBLIC_URL = process.env.GROVE_PUBLIC_URL ?? "http://127.0.0.1:8787";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Any error that isn't one of ours becomes INTERNAL_ERROR, so callers always get a code. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UserError) throw e;

    console.error("namespace action failed", e);
    fail("INTERNAL_ERROR", String(e instanceof Error ? e.message : e).slice(0, 300));
  }
}

type RepoRow = { name: string; state: string; description: string; forked_from: string | null; created_at: number };

async function repoRow(d: Sql, name: string): Promise<RepoRow | undefined> {
  const [row] = await d.execute<RepoRow>("SELECT name, state, description, forked_from, created_at FROM repos WHERE name = ?", name);

  return row;
}

const forking = (row: RepoRow | undefined) => row?.state === "forking" || row?.state === "copying";

type Scope = "read" | "write";

async function newToken(d: Sql, repo: string, scope: Scope, ttl: number) {
  const token = `grv_${randomBytes(24).toString("base64url")}`;
  const id = randomBytes(8).toString("hex");
  const expiresAt = Date.now() + ttlSeconds(ttl) * 1000;

  await d.execute("INSERT INTO tokens (id, repo, hash, scope, expires_at) VALUES (?, ?, ?, ?, ?)", id, repo, sha256(token), scope, expiresAt);

  return { id, token, scope, expiresAt: new Date(expiresAt).toISOString() };
}

const remote = (ns: string, name: string) => `${PUBLIC_URL}/${ns}/${name}.git`;

export const namespace = actor({
  // A fork that falls back to a copy runs inside one fork call; a large repo takes a while.
  options: { actionTimeout: 10 * 60_000 },
  // Names whose fork is under way in this process: a second fork onto one is FORK_IN_PROGRESS.
  createVars: () => ({ forking: new Set<string>() }),
  db: db({
    onMigrate: async (d) => {
      await d.execute("CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, state TEXT NOT NULL, description TEXT, forked_from TEXT, created_at INTEGER NOT NULL)");
      await d.execute("CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, repo TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)");
    },
  }),
  actions: {
    create: (c, rawName: string, rawOpts?: CreateOpts) => guarded(async () => {
      const name = checkName(rawName);
      const opts = createOpts(rawOpts);
      const [ns = ""] = c.key;

      if (c.vars.forking.has(name)) fail("FORK_IN_PROGRESS", `repo ${name} is being forked`);

      const row = await repoRow(c.db, name);

      if (row?.state === "ready") fail("ALREADY_EXISTS", `repo ${name} already exists`);

      if (forking(row)) fail("FORK_IN_PROGRESS", `repo ${name} is being forked`);

      // Intent first: a crash after this leaves a 'creating' row that a retry finishes.
      await c.db.execute("INSERT OR REPLACE INTO repos (name, state, description, created_at) VALUES (?, 'creating', ?, ?)", name, opts.description ?? "", Date.now());
      await c.client<typeof registry>().repo.getOrCreate([ns, name], { createWithInput: opts }).info();
      await c.db.execute("UPDATE repos SET state = 'ready' WHERE name = ?", name);

      const t = await newToken(c.db, name, "write", 3600);

      return { name, remote: remote(ns, name), token: t.token, tokenExpiresAt: t.expiresAt };
    }),
    get: (c, name: string) => guarded(async () => {
      const row = await repoRow(c.db, name);
      const [ns = ""] = c.key;

      if (forking(row)) fail("FORK_IN_PROGRESS", `repo ${name} is still being forked`);

      if (!row || row.state !== "ready") fail("NOT_FOUND", `repo ${name} not found`);

      const info = await c.client<typeof registry>().repo.get([ns, name]).info();

      return { ...row, remote: remote(ns, name), ...info };
    }),
    list: (c, opts?: ListOpts) => guarded(async () => {
      const limit = listLimit(opts);

      return c.db.execute<Omit<RepoRow, "state">>("SELECT name, description, forked_from, created_at FROM repos WHERE state = 'ready' ORDER BY name LIMIT ?", limit);
    }),
    delete: (c, name: string) => guarded(async () => {
      const [ns = ""] = c.key;

      if (!(await repoRow(c.db, name))) fail("NOT_FOUND", `repo ${name} not found`);

      // Tombstone first, then destroy; a restart finishes a 'deleting' row.
      await c.db.execute("UPDATE repos SET state = 'deleting' WHERE name = ?", name);

      try {
        await c.client<typeof registry>().repo.get([ns, name]).destroy();
      } catch {
        // already gone
      }

      await c.db.execute("DELETE FROM repos WHERE name = ?", name);
      await c.db.execute("DELETE FROM tokens WHERE repo = ?", name);

      return true;
    }),
    /**
     * Forks `source` into `name` with Rivet's actor fork: copy-on-write, all refs and objects.
     * Rivet refuses a fork of an actor already 16 forks deep; then the new repo is a copy, filled
     * page by page (`mode: "copy"`). Its row says 'copying' first, so a retry resumes the copy.
     */
    fork: (c, source: string, rawName: string, rawOpts?: ForkInput) => guarded(async () => {
      const name = checkName(rawName);
      const opts = forkOpts(rawOpts);

      if (c.vars.forking.has(name)) fail("FORK_IN_PROGRESS", `repo ${name} is being forked`);

      c.vars.forking.add(name);

      try {
        return await forkInto(c, source, name, opts);
      } finally {
        c.vars.forking.delete(name);
      }
    }),
    createToken: (c, repo: string, scope: Scope = "write", ttl = 3600) => guarded(async () => {
      if (scope !== "read" && scope !== "write") fail("INVALID_INPUT", "scope must be read or write");

      if (!(await repoRow(c.db, repo))) fail("NOT_FOUND", `repo ${repo} not found`);

      return newToken(c.db, repo, scope, ttl);
    }),
    listTokens: (c, repo: string) => guarded(async () => {
      const rows = await c.db.execute<{ id: string; scope: string; expires_at: number; revoked: number }>(
        "SELECT id, scope, expires_at, revoked FROM tokens WHERE repo = ?", repo);

      return rows.map((t) => ({ id: t.id, scope: t.scope, expiresAt: new Date(t.expires_at).toISOString(), revoked: t.revoked !== 0 }));
    }),
    revokeToken: (c, id: string) => guarded(async () => {
      await c.db.execute("UPDATE tokens SET revoked = 1 WHERE id = ?", id);

      return true;
    }),
    /** Called by a repo actor on every git request. Returns the token's scope, or null. */
    checkToken: async (c, repo: string, token: string) => {
      const [t] = await c.db.execute<{ scope: string; expires_at: number; revoked: number }>(
        "SELECT scope, expires_at, revoked FROM tokens WHERE hash = ? AND repo = ?", sha256(token), repo);

      if (!t || t.revoked || t.expires_at < Date.now()) return null;

      return t.scope;
    },
  },
});

type NamespaceContext = ActorContextOf<typeof namespace>;

/** Rivet's answer to a fork: made, already made by an earlier try, or refused as too deep. */
async function rivetFork(c: NamespaceContext, source: string, name: string, opts: ForkInput): Promise<"fork" | "copy"> {
  const [ns = ""] = c.key;
  const client = c.client<typeof registry>();
  const srcId = await client.repo.get([ns, source]).resolve();

  try {
    await client.repo.fork(srcId, { key: [ns, name], input: opts });
  } catch (e) {
    if (!RivetError.isRivetError(e)) throw e;

    if (e.group === "actor" && e.code === "fork_too_deep") return "copy";

    // The key is taken: an earlier attempt already made this fork. Rivet guarantees one child per key.
    if (e.code !== "duplicate_key") throw e;
  }

  return "fork";
}

/** The fork itself; `fork` makes sure only one runs per name. */
async function forkInto(c: NamespaceContext, source: string, name: string, opts: ForkInput) {
  const [ns = ""] = c.key;
  const src = await repoRow(c.db, source);

  if (!src || src.state !== "ready") fail("NOT_FOUND", `repo ${source} not found`);

  const row = await repoRow(c.db, name);

  if (row?.state === "ready") fail("ALREADY_EXISTS", `repo ${name} already exists`);

  const client = c.client<typeof registry>();
  const started = performance.now();
  let mode: "fork" | "copy" = row?.state === "copying" ? "copy" : "fork";

  if (mode === "fork") {
    await c.db.execute("INSERT OR REPLACE INTO repos (name, state, description, forked_from, created_at) VALUES (?, 'forking', ?, ?, ?)",
      name, opts.description ?? src.description, source, Date.now());
    mode = await rivetFork(c, source, name, opts);
  }

  if (mode === "copy") {
    await c.db.execute("UPDATE repos SET state = 'copying' WHERE name = ?", name);

    const read = await newToken(c.db, source, "read", 3600);
    const child = client.repo.getOrCreate([ns, name], { createWithInput: { description: opts.description ?? src.description } });

    while (!(await child.copyFrom({ source, token: read.token, opts })).done) {
      // the next slice
    }

    await c.db.execute("DELETE FROM tokens WHERE id = ?", read.id);
  }

  const forkMs = Math.round(performance.now() - started);

  await c.db.execute("UPDATE repos SET state = 'ready' WHERE name = ?", name);

  const t = await newToken(c.db, name, "write", 3600);

  return { name, forkedFrom: source, mode, forkMs, remote: remote(ns, name), token: t.token };
}
