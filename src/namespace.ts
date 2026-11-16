// One namespace = one Rivet actor: the list of repos, their lifecycle, and tokens.
// The API is shaped like Cloudflare Artifacts' Workers binding.
import { actor, UserError } from "rivetkit";
import { db } from "rivetkit/db";
import { createHash, randomBytes } from "node:crypto";
import type { ForkInput } from "./repo.ts";

type Db = { execute: (sql: string, ...args: unknown[]) => Promise<Record<string, unknown>[]> };
const PUBLIC_URL = process.env.GROVE_PUBLIC_URL ?? "http://127.0.0.1:8787";
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function fail(code: string, message: string): never { throw new UserError(message, { code }); }

async function repoRow(d: Db, name: string) {
  return (await d.execute("SELECT name, state, description, forked_from, created_at FROM repos WHERE name = ?", name))[0];
}

async function newToken(d: Db, repo: string, scope: "read" | "write", ttl: number) {
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 31_536_000) fail("INVALID_TTL", "ttl must be 60..31536000 seconds");
  const token = `grv_${randomBytes(24).toString("base64url")}`;
  const id = randomBytes(8).toString("hex");
  const expiresAt = Date.now() + ttl * 1000;
  await d.execute("INSERT INTO tokens (id, repo, hash, scope, expires_at) VALUES (?, ?, ?, ?, ?)", id, repo, sha256(token), scope, expiresAt);
  return { id, token, scope, expiresAt: new Date(expiresAt).toISOString() };
}

export const namespace = actor({
  // A fork that falls back to a copy runs inside one fork call; a large repo takes a while.
  options: { actionTimeout: 10 * 60_000 },
  db: db({
    onMigrate: async (d) => {
      await d.execute("CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, state TEXT NOT NULL, description TEXT, forked_from TEXT, created_at INTEGER NOT NULL)");
      await d.execute("CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, repo TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)");
    },
  }),
  actions: {
    create: async (c, name: string, opts: { description?: string; defaultBranch?: string } = {}) => {
      if (!NAME.test(name)) fail("INVALID_REPO_NAME", `invalid repo name: ${name}`);
      const row = await repoRow(c.db, name);
      if (row && row.state === "ready") fail("ALREADY_EXISTS", `repo ${name} already exists`);
      // Intent first: a crash after this leaves a 'creating' row that a retry finishes.
      await c.db.execute("INSERT OR REPLACE INTO repos (name, state, description, created_at) VALUES (?, 'creating', ?, ?)", name, opts.description ?? "", Date.now());
      await c.client<any>().repo.getOrCreate([c.key[0], name], { createWithInput: { defaultBranch: opts.defaultBranch, description: opts.description } }).info();
      await c.db.execute("UPDATE repos SET state = 'ready' WHERE name = ?", name);
      const t = await newToken(c.db, name, "write", 3600);
      return { name, remote: `${PUBLIC_URL}/${c.key[0]}/${name}.git`, token: t.token, tokenExpiresAt: t.expiresAt };
    },
    get: async (c, name: string) => {
      const row = await repoRow(c.db, name);
      if (!row || row.state !== "ready") fail("NOT_FOUND", `repo ${name} not found`);
      const info = await c.client<any>().repo.get([c.key[0], name]).info();
      return { ...row, remote: `${PUBLIC_URL}/${c.key[0]}/${name}.git`, ...info };
    },
    list: async (c, opts: { limit?: number } = {}) => {
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
      return await c.db.execute("SELECT name, description, forked_from, created_at FROM repos WHERE state = 'ready' ORDER BY name LIMIT ?", limit);
    },
    delete: async (c, name: string) => {
      const row = await repoRow(c.db, name);
      if (!row) fail("NOT_FOUND", `repo ${name} not found`);
      // Tombstone first, then destroy; a restart finishes a 'deleting' row.
      await c.db.execute("UPDATE repos SET state = 'deleting' WHERE name = ?", name);
      try { await c.client<any>().repo.get([c.key[0], name]).destroy(); } catch { /* already gone */ }
      await c.db.execute("DELETE FROM repos WHERE name = ?", name);
      await c.db.execute("DELETE FROM tokens WHERE repo = ?", name);
      return true;
    },
    /**
     * Forks `source` into `name` with Rivet's actor fork: copy-on-write, all refs and objects.
     * Rivet refuses a fork of an actor already 16 forks deep; then the new repo is a copy, filled
     * page by page (`mode: "copy"`). Its row says 'copying' first, so a retry resumes the copy.
     */
    fork: async (c, source: string, name: string, opts: ForkInput = {}) => {
      if (!NAME.test(name)) fail("INVALID_REPO_NAME", `invalid repo name: ${name}`);
      const src = await repoRow(c.db, source);
      if (!src || src.state !== "ready") fail("NOT_FOUND", `repo ${source} not found`);
      const row = await repoRow(c.db, name);
      if (row && row.state === "ready") fail("ALREADY_EXISTS", `repo ${name} already exists`);
      const client = c.client<any>();
      const started = performance.now();
      let mode = row?.state === "copying" ? "copy" : "fork";
      if (mode === "fork") {
        await c.db.execute("INSERT OR REPLACE INTO repos (name, state, description, forked_from, created_at) VALUES (?, 'forking', ?, ?, ?)", name, opts.description ?? src.description, source, Date.now());
        const srcId = await client.repo.get([c.key[0], source]).resolve();
        try {
          await client.repo.fork(srcId, { key: [c.key[0], name], input: opts });
        } catch (e: any) {
          // The key is taken: an earlier attempt already made this fork. Rivet guarantees one child per key.
          if (e?.group === "actor" && e?.code === "fork_too_deep") mode = "copy";
          else if (e?.code !== "duplicate_key") throw e;
        }
      }
      if (mode === "copy") {
        await c.db.execute("UPDATE repos SET state = 'copying' WHERE name = ?", name);
        const read = await newToken(c.db, source, "read", 3600);
        const child = client.repo.getOrCreate([c.key[0], name], { createWithInput: { description: opts.description ?? src.description } });
        while (!(await child.copyFrom({ source, token: read.token, opts })).done) { /* the next slice */ }
        await c.db.execute("DELETE FROM tokens WHERE id = ?", read.id);
      }
      const forkMs = Math.round(performance.now() - started);
      await c.db.execute("UPDATE repos SET state = 'ready' WHERE name = ?", name);
      const t = await newToken(c.db, name, "write", 3600);
      return { name, forkedFrom: source, mode, forkMs, remote: `${PUBLIC_URL}/${c.key[0]}/${name}.git`, token: t.token };
    },
    createToken: async (c, repo: string, scope: "read" | "write" = "write", ttl = 3600) => {
      if (!(await repoRow(c.db, repo))) fail("NOT_FOUND", `repo ${repo} not found`);
      return newToken(c.db, repo, scope, ttl);
    },
    listTokens: async (c, repo: string) =>
      (await c.db.execute("SELECT id, scope, expires_at, revoked FROM tokens WHERE repo = ?", repo)).map((t) => ({
        id: t.id, scope: t.scope, expiresAt: new Date(t.expires_at as number).toISOString(), revoked: !!t.revoked,
      })),
    revokeToken: async (c, id: string) => {
      await c.db.execute("UPDATE tokens SET revoked = 1 WHERE id = ?", id);
      return true;
    },
    /** Called by a repo actor on every git request. Returns the token's scope, or null. */
    checkToken: async (c, repo: string, token: string) => {
      const t = (await c.db.execute("SELECT scope, expires_at, revoked FROM tokens WHERE hash = ? AND repo = ?", sha256(token), repo))[0];
      if (!t || t.revoked || (t.expires_at as number) < Date.now()) return null;
      return t.scope as string;
    },
  },
});
