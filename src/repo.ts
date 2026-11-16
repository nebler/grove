// One git repository = one Rivet actor. Its SQLite holds every object (compressed) and ref.
// Git's smart HTTP protocol is served from onRequest (see serve.ts); the file API is actions.
import { actor, UserError } from "rivetkit";
import { db } from "rivetkit/db";
import { GcRaced, collectGarbage } from "./gc.ts";
import { type Commit, type TreeEntry, encodeCommit, encodeTree, parseCommit, parseTree } from "./git.ts";
import {
  type Db, MAX_FILE_BYTES, MAX_PUSH_BYTES, advertise, exportPage, fullRef, getObject, getRefs, parseExportPage, putObject, readBody, receivePack,
  uploadPackV1, uploadPackV2,
} from "./serve.ts";

export interface RepoInput { defaultBranch?: string; description?: string }
export interface ForkInput { readOnly?: boolean; defaultBranchOnly?: boolean; description?: string }

/** A copy's steps, in order; the step reached and its cursor live in meta (`copy:<step>`). */
const COPY_STEPS = ["objects", "deltas"] as const;
// Each copyFrom call stops after this long so it stays well inside Rivet's action timeout.
const COPY_SLICE_MS = 20_000;

// How long after a failed or interrupted push its leftover objects are collected.
const GC_DELAY_MS = Number(process.env.GROVE_GC_DELAY_MS ?? 10 * 60_000);

/** Schedules a gc unless one is already due; `gcAt` in meta survives restarts, as the schedule does. */
async function scheduleGc(c: { db: Db; schedule: { after(ms: number, action: string): Promise<string> } }, ms = GC_DELAY_MS) {
  const at = Number((await c.db.execute("SELECT v FROM meta WHERE k = 'gcAt'"))[0]?.v ?? 0);
  if (at > Date.now()) return;
  await c.schedule.after(ms, "gc");
  await c.db.execute("INSERT OR REPLACE INTO meta VALUES ('gcAt', ?)", String(Date.now() + ms));
  console.log(`GC scheduled in ${Math.round(ms / 1000)} s`);
}

async function getMeta(d: Db): Promise<Record<string, string>> {
  const rows = await d.execute("SELECT k, v FROM meta");
  return Object.fromEntries(rows.map((r) => [r.k as string, r.v as string]));
}

/** Flattens a tree into path -> entry (blobs, links and submodules; not directories). */
async function flatten(d: Db, treeOid: string, prefix = "", out = new Map<string, TreeEntry>()) {
  const t = await getObject(d, treeOid);
  if (!t) throw new Error(`missing tree ${treeOid}`);
  for (const e of parseTree(t.data)) {
    const path = prefix + e.name;
    if (e.mode === "40000") await flatten(d, e.oid, `${path}/`, out);
    else out.set(path, e);
  }
  return out;
}

/** Writes the trees for a flat path -> entry map and returns the root tree's id. */
async function buildTree(d: Db, files: Map<string, TreeEntry>): Promise<string> {
  type Dir = { files: TreeEntry[]; dirs: Map<string, Dir> };
  const root: Dir = { files: [], dirs: new Map() };
  for (const [path, e] of files) {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      if (!dir.dirs.has(part)) dir.dirs.set(part, { files: [], dirs: new Map() });
      dir = dir.dirs.get(part)!;
    }
    dir.files.push({ ...e, name: parts.at(-1)! });
  }
  const write = async (dir: Dir): Promise<string> => {
    const entries = [...dir.files];
    for (const [name, sub] of dir.dirs) entries.push({ mode: "40000", name, oid: await write(sub) });
    return putObject(d, "tree", encodeTree(entries));
  };
  return write(root);
}

async function resolveRef(d: Db, ref: string): Promise<string | null> {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  const refs = await getRefs(d);
  if (ref === "HEAD") ref = fullRef((await getMeta(d)).defaultBranch);
  return refs.get(fullRef(ref)) ?? refs.get(ref) ?? null;
}

async function findPath(d: Db, commitOid: string, path: string): Promise<TreeEntry | null> {
  const c = await getObject(d, commitOid);
  if (!c) return null;
  let entry: TreeEntry = { mode: "40000", name: "", oid: parseCommit(c.data).tree };
  for (const part of path.split("/").filter(Boolean)) {
    if (entry.mode !== "40000") return null;
    const t = await getObject(d, entry.oid);
    const next = parseTree(t!.data).find((e) => e.name === part);
    if (!next) return null;
    entry = next;
  }
  return entry;
}

function sig(who: { name?: string; email?: string } | undefined) {
  const s = Math.floor(Date.now() / 1000);
  return `${who?.name ?? "grove"} <${who?.email ?? "grove@localhost"}> ${s} +0000`;
}

function tokenFrom(req: Request): string | null {
  const h = req.headers.get("x-grove-authorization") ?? "";
  if (h.startsWith("Bearer ")) return h.slice(7);
  if (h.startsWith("Basic ")) { const s = Buffer.from(h.slice(6), "base64").toString(); return s.slice(s.indexOf(":") + 1); }
  return null;
}

// ---- the actor ----

export const repo = actor({
  // Only this actor writes its repository, and a crash ends its pushes, so these in-memory
  // counters are exact: `pushing` is the pushes under way, `writes` counts every push and commit
  // begun (a gc gives up if it moved while marking).
  createVars: () => ({ pushing: 0, writes: 0 }),
  db: db({
    onMigrate: async (d) => {
      // z: the zlib-compressed content, which is also the object's body in a packfile.
      await d.execute("CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)");
      // The delta an object was pushed as (its base, the delta's size and compressed bytes),
      // reused when we send it; a table of its own so reading objects never walks past it.
      await d.execute("CREATE TABLE IF NOT EXISTS deltas (oid TEXT PRIMARY KEY, base TEXT NOT NULL, size INTEGER NOT NULL, z BLOB NOT NULL)");
      await d.execute("CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL)");
      await d.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    },
  }),
  onCreate: async (c, input: RepoInput | undefined) => {
    await c.db.execute("INSERT OR IGNORE INTO meta VALUES ('defaultBranch', ?)", input?.defaultBranch ?? "main");
    await c.db.execute("INSERT OR IGNORE INTO meta VALUES ('description', ?)", input?.description ?? "");
    await c.db.execute("INSERT OR IGNORE INTO meta VALUES ('readOnly', '0')");
  },
  // Runs once in a new fork, in the same commit as the fork record. Kept to a few statements: Rivet gives it 5 s.
  onFork: async (c, fork) => {
    const input = (fork.input ?? {}) as ForkInput;
    await c.db.execute("INSERT OR REPLACE INTO meta VALUES ('readOnly', ?)", input.readOnly ? "1" : "0");
    if (input.description !== undefined) await c.db.execute("INSERT OR REPLACE INTO meta VALUES ('description', ?)", input.description);
    await c.db.execute("INSERT OR REPLACE INTO meta VALUES ('forkedFrom', ?)", fork.key.join("/"));
    if (input.defaultBranchOnly) {
      const m = await getMeta(c.db);
      await c.db.execute("DELETE FROM refs WHERE name <> ?", fullRef(m.defaultBranch));
    }
  },
  // A push that was under way when the process died left objects no ref reaches.
  onWake: async (c) => {
    if ((await c.db.execute("SELECT 1 FROM meta WHERE k = 'pushStarted'")).length) {
      await scheduleGc(c);
      await c.db.execute("DELETE FROM meta WHERE k = 'pushStarted'");
    }
  },
  onRequest: async (c, req) => {
    const [ns, name] = c.key as string[];
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*?\/request/, "");
    const service = path === "/info/refs" ? url.searchParams.get("service") : path.slice(1);
    if (service !== "git-upload-pack" && service !== "git-receive-pack" && service !== "export") return new Response("not found", { status: 404 });

    const token = tokenFrom(req);
    const scope = token ? await c.client<any>().namespace.getOrCreate([ns]).checkToken(name, token) : null;
    if (!scope) return new Response("authentication required", { status: 401, headers: { "www-authenticate": 'Basic realm="grove"' } });
    const meta = await getMeta(c.db);
    if (service === "git-receive-pack" && (scope !== "write" || meta.readOnly === "1")) {
      return new Response(meta.readOnly === "1" ? "repository is read-only" : "token is read-only", { status: 403 });
    }

    // A copy of this repository reads it page by page (see copyFrom), with a token like git's.
    if (service === "export") {
      const table = url.searchParams.get("table");
      if (table === "refs") return Response.json({ refs: Object.fromEntries(await getRefs(c.db)), defaultBranch: meta.defaultBranch, description: meta.description });
      if (table !== "objects" && table !== "deltas") return new Response("bad table", { status: 400 });
      return new Response(await exportPage(c.db, table, url.searchParams.get("after") ?? ""), { headers: { "content-type": "application/octet-stream" } });
    }

    const v2 = (req.headers.get("git-protocol") ?? "").includes("version=2");
    if (path === "/info/refs") {
      return new Response(advertise(service, await getRefs(c.db), meta.defaultBranch, v2), {
        headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
      });
    }
    const { body, tooLarge } = await readBody(req, service === "git-receive-pack" ? MAX_PUSH_BYTES : Infinity);
    if (service === "git-receive-pack") {
      c.vars.writes++;
      if (c.vars.pushing++ === 0) await c.db.execute("INSERT OR REPLACE INTO meta VALUES ('pushStarted', ?)", String(Date.now()));
      let clean = false;
      try {
        const r = await receivePack(c.db, (fn) => (c.db as any).transaction(fn), body, tooLarge);
        clean = r.clean;
        return r.res;
      } finally {
        if (--c.vars.pushing === 0) await c.db.execute("DELETE FROM meta WHERE k = 'pushStarted'");
        if (!clean) await scheduleGc(c);
      }
    }
    return v2 ? uploadPackV2(c.db, body, meta.defaultBranch) : uploadPackV1(c.db, body);
  },
  actions: {
    info: async (c) => {
      const meta = await getMeta(c.db);
      const n = await c.db.execute("SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes, coalesce(sum(length(z)), 0) AS stored FROM objects");
      return { key: c.key, ...meta, refs: Object.fromEntries(await getRefs(c.db)), objects: n[0].n, bytes: n[0].bytes, storedBytes: n[0].stored, forkChain: c.forkChain, sqlite: (c.db as any).nativeMetrics?.() ?? null };
    },
    /** Commits file changes to a branch. `files` maps a path to its new text, or null to delete it. */
    commit: async (c, args: { branch?: string; expect?: string | null; files: Record<string, string | null>; message: string; author?: { name?: string; email?: string } }) => {
      const meta = await getMeta(c.db);
      if (meta.readOnly === "1") throw new UserError("repository is read-only", { code: "read_only" });
      for (const [path, text] of Object.entries(args.files)) {
        if (text !== null && Buffer.byteLength(text) > MAX_FILE_BYTES) {
          throw new UserError(`${path} is over the limit of 32 MiB per file`, { code: "INVALID_INPUT", metadata: { code: 10100 } });
        }
      }
      const ref = fullRef(args.branch ?? meta.defaultBranch);
      c.vars.writes++;
      const result = await (c.db as any).transaction(async (tx: Db) => {
        const cur = ((await tx.execute("SELECT oid FROM refs WHERE name = ?", ref))[0]?.oid as string | undefined) ?? null;
        if (args.expect !== undefined && args.expect !== cur) {
          throw new UserError(`branch moved: expected ${args.expect}, is ${cur}`, { code: "conflict", metadata: { current: cur } });
        }
        const files = cur ? await flatten(tx, parseCommit((await getObject(tx, cur))!.data).tree) : new Map<string, TreeEntry>();
        for (const [path, text] of Object.entries(args.files)) {
          if (text === null) files.delete(path);
          else files.set(path, { mode: "100644", name: path, oid: await putObject(tx, "blob", Buffer.from(text)) });
        }
        const tree = await buildTree(tx, files);
        const commit: Commit = { tree, parents: cur ? [cur] : [], author: sig(args.author), committer: sig(args.author), message: `${args.message}\n` };
        const oid = await putObject(tx, "commit", encodeCommit(commit));
        await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", ref, oid);
        return { commit: oid, tree, parent: cur, branch: ref };
      });
      // Sent only after the commit is durable, so a listener never sees a change a rollback undid.
      c.broadcast("branchMoved", { branch: result.branch, from: result.parent, to: result.commit });
      return result;
    },
    read: async (c, args: { ref?: string; path: string }) => {
      const at = await resolveRef(c.db, args.ref ?? "HEAD");
      if (!at) return null;
      const e = await findPath(c.db, at, args.path);
      if (!e || e.mode === "40000") return null;
      return (await getObject(c.db, e.oid))!.data.toString("utf8");
    },
    list: async (c, args: { ref?: string; path?: string }) => {
      const at = await resolveRef(c.db, args.ref ?? "HEAD");
      if (!at) return [];
      const e = await findPath(c.db, at, args.path ?? "");
      if (!e || e.mode !== "40000") return [];
      return parseTree((await getObject(c.db, e.oid))!.data).map((x) => ({ name: x.name, mode: x.mode, oid: x.oid }));
    },
    log: async (c, args: { ref?: string; limit?: number }) => {
      let at = await resolveRef(c.db, args.ref ?? "HEAD");
      const out: { oid: string; message: string; author: string }[] = [];
      while (at && out.length < (args.limit ?? 20)) {
        const cm = parseCommit((await getObject(c.db, at))!.data);
        out.push({ oid: at, message: cm.message.trim(), author: cm.author });
        at = cm.parents[0] ?? null;
      }
      return out;
    },
    /** Deletes objects no ref reaches. Waits for pushes under way; runs on a schedule after a failed push. */
    gc: async (c) => {
      if (c.vars.pushing) { await scheduleGc(c, 60_000); return { deferred: "a push is under way" }; }
      const writes = c.vars.writes;
      try {
        const r = await collectGarbage(c.db, (fn) => (c.db as any).transaction(fn), () => c.vars.writes === writes && c.vars.pushing === 0);
        await c.db.execute("DELETE FROM meta WHERE k = 'gcAt'");
        return r;
      } catch (e) {
        if (!(e instanceof GcRaced)) throw e;
        await c.db.execute("DELETE FROM meta WHERE k = 'gcAt'");
        await scheduleGc(c, 60_000);
        return { deferred: "a write began during gc" };
      }
    },
    /**
     * Fills this new repository with a copy of `source`, for a fork Rivet refuses (too deep).
     * Resumable: the refs are captured first, then objects and deltas are copied in oid order,
     * each page in one transaction with its cursor; the refs land last, in one transaction.
     * Returns done=false when it stopped to stay inside the action timeout; call it again.
     */
    copyFrom: async (c, args: { source: string; token: string; opts: ForkInput }) => {
      const meta = await getMeta(c.db);
      if (meta.copiedFrom) return { done: true };
      const src = c.client<any>().repo.get([c.key[0], args.source]);
      const get = async (q: string) => {
        const res = await src.fetch(`/export?${q}`, { headers: { "x-grove-authorization": `Bearer ${args.token}` } });
        if (!res.ok) throw new Error(`copy from ${args.source}: ${res.status} ${await res.text()}`);
        return res;
      };
      if (!meta["copy:refs"]) {
        const refs = await (await get("table=refs")).json();
        await c.db.execute("INSERT OR REPLACE INTO meta VALUES ('copy:refs', ?)", JSON.stringify(refs));
      }
      const started = Date.now();
      for (const step of COPY_STEPS) {
        let after = meta[`copy:${step}`] ?? "";
        if (after === "done") continue;
        for (;;) {
          if (Date.now() - started > COPY_SLICE_MS) return { done: false };
          const rows = parseExportPage(Buffer.from(await (await get(`table=${step}&after=${after}`)).arrayBuffer()));
          const last = rows.at(-1)?.oid ?? "done";
          await (c.db as any).transaction(async (tx: Db) => {
            for (const r of rows) {
              if (step === "objects") await tx.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", r.oid, r.type, r.size, r.z);
              else await tx.execute("INSERT OR IGNORE INTO deltas (oid, base, size, z) VALUES (?, ?, ?, ?)", r.oid, r.base, r.size, r.z);
            }
            await tx.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", `copy:${step}`, last);
          });
          if (last === "done") break;
          after = last;
        }
      }
      const captured = JSON.parse((await getMeta(c.db))["copy:refs"]) as { refs: Record<string, string>; defaultBranch: string; description: string };
      await (c.db as any).transaction(async (tx: Db) => {
        const keep = fullRef(captured.defaultBranch);
        for (const [name, oid] of Object.entries(captured.refs)) {
          if (args.opts.defaultBranchOnly && name !== keep) continue;
          await tx.execute("INSERT OR REPLACE INTO refs (name, oid) VALUES (?, ?)", name, oid);
        }
        await tx.execute("INSERT OR REPLACE INTO meta VALUES ('defaultBranch', ?)", captured.defaultBranch);
        await tx.execute("INSERT OR REPLACE INTO meta VALUES ('description', ?)", args.opts.description ?? captured.description);
        await tx.execute("INSERT OR REPLACE INTO meta VALUES ('readOnly', ?)", args.opts.readOnly ? "1" : "0");
        await tx.execute("INSERT OR REPLACE INTO meta VALUES ('forkedFrom', ?)", `${c.key[0]}/${args.source}`);
        await tx.execute("INSERT OR REPLACE INTO meta VALUES ('copiedFrom', ?)", `${c.key[0]}/${args.source}`);
        await tx.execute("DELETE FROM meta WHERE k LIKE 'copy:%'");
      });
      return { done: true };
    },
    destroy: (c) => { c.destroy(); return true; },
  },
});
