// One git repository = one Rivet actor. Its SQLite holds every object (compressed) and ref.
// Git's smart HTTP protocol is served from onRequest (see serve.ts); the file API is actions.
import { actor, UserError } from "rivetkit";
import { db } from "rivetkit/db";
import { type Commit, type TreeEntry, encodeCommit, encodeTree, parseCommit, parseTree } from "./git.ts";
import {
  type Db, advertise, fullRef, getObject, getRefs, putObject, readBody, receivePack, uploadPackV1, uploadPackV2,
} from "./serve.ts";

export interface RepoInput { defaultBranch?: string; description?: string }
export interface ForkInput { readOnly?: boolean; defaultBranchOnly?: boolean; description?: string }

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
  onRequest: async (c, req) => {
    const [ns, name] = c.key as string[];
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*?\/request/, "");
    const service = path === "/info/refs" ? url.searchParams.get("service") : path.slice(1);
    if (service !== "git-upload-pack" && service !== "git-receive-pack") return new Response("not found", { status: 404 });

    const token = tokenFrom(req);
    const scope = token ? await c.client<any>().namespace.getOrCreate([ns]).checkToken(name, token) : null;
    if (!scope) return new Response("authentication required", { status: 401, headers: { "www-authenticate": 'Basic realm="grove"' } });
    const meta = await getMeta(c.db);
    if (service === "git-receive-pack" && (scope !== "write" || meta.readOnly === "1")) {
      return new Response(meta.readOnly === "1" ? "repository is read-only" : "token is read-only", { status: 403 });
    }

    const v2 = (req.headers.get("git-protocol") ?? "").includes("version=2");
    if (path === "/info/refs") {
      return new Response(advertise(service, await getRefs(c.db), meta.defaultBranch, v2), {
        headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
      });
    }
    const body = await readBody(req);
    if (service === "git-receive-pack") return receivePack(c.db, (fn) => (c.db as any).transaction(fn), body);
    return v2 ? uploadPackV2(c.db, body, meta.defaultBranch) : uploadPackV1(c.db, body);
  },
  actions: {
    info: async (c) => {
      const meta = await getMeta(c.db);
      const n = await c.db.execute("SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes, coalesce(sum(length(z)), 0) AS stored FROM objects");
      return { key: c.key, ...meta, refs: Object.fromEntries(await getRefs(c.db)), objects: n[0].n, bytes: n[0].bytes, storedBytes: n[0].stored, forkChain: c.forkChain };
    },
    /** Commits file changes to a branch. `files` maps a path to its new text, or null to delete it. */
    commit: async (c, args: { branch?: string; expect?: string | null; files: Record<string, string | null>; message: string; author?: { name?: string; email?: string } }) => {
      const meta = await getMeta(c.db);
      if (meta.readOnly === "1") throw new UserError("repository is read-only", { code: "read_only" });
      const ref = fullRef(args.branch ?? meta.defaultBranch);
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
    destroy: (c) => { c.destroy(); return true; },
  },
});
