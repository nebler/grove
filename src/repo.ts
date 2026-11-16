// One git repository = one Rivet actor. Its SQLite holds every object and ref.
// Git's smart HTTP protocol (v1) is served from onRequest; the file API is actions.
import { actor, UserError } from "rivetkit";
import { db } from "rivetkit/db";
import { existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
  type Commit, type ObjectType, type TreeEntry, FLUSH, ZERO, encodeCommit, encodeTree, hashObject,
  parseCommit, parsePack, parseTree, pkt, readPktLines, references, sideband, writePack,
} from "./git.ts";

type Db = { execute: (sql: string, ...args: unknown[]) => Promise<Record<string, unknown>[]> };
const AGENT = "agent=grove/0.1";
// Well under Rivet's 128 MiB of changed pages per transaction (a row costs more than its bytes).
const BATCH_BYTES = 32 << 20;
const PAUSE_FILE = "/root/.rivetkit/grove-pause-push";

export interface RepoInput { defaultBranch?: string; description?: string }
export interface ForkInput { readOnly?: boolean; defaultBranchOnly?: boolean; description?: string }

async function getObject(d: Db, oid: string): Promise<{ type: ObjectType; data: Buffer } | null> {
  const r = await d.execute("SELECT type, data FROM objects WHERE oid = ?", oid);
  return r.length ? { type: r[0].type as ObjectType, data: Buffer.from(r[0].data as Uint8Array) } : null;
}
async function putObject(d: Db, type: ObjectType, data: Uint8Array): Promise<string> {
  const oid = hashObject(type, data);
  await d.execute("INSERT OR IGNORE INTO objects (oid, type, data) VALUES (?, ?, ?)", oid, type, data);
  return oid;
}
async function getMeta(d: Db): Promise<Record<string, string>> {
  const rows = await d.execute("SELECT k, v FROM meta");
  return Object.fromEntries(rows.map((r) => [r.k as string, r.v as string]));
}
async function getRefs(d: Db): Promise<Map<string, string>> {
  const rows = await d.execute("SELECT name, oid FROM refs ORDER BY name");
  return new Map(rows.map((r) => [r.name as string, r.oid as string]));
}
function fullRef(branch: string) { return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`; }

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

// ---- git smart HTTP ----

function advertise(service: string, refs: Map<string, string>, meta: Record<string, string>): Buffer {
  const head = refs.get(fullRef(meta.defaultBranch));
  const caps = service === "git-upload-pack"
    ? `side-band-64k ofs-delta no-progress symref=HEAD:${fullRef(meta.defaultBranch)} ${AGENT}`
    : `report-status delete-refs ofs-delta ${AGENT}`;
  const lines: string[] = [];
  const all: [string, string][] = [];
  if (service === "git-upload-pack" && head) all.push(["HEAD", head]);
  for (const [n, o] of refs) all.push([n, o]);
  if (all.length === 0) lines.push(`${ZERO} capabilities^{}\0${caps}\n`);
  all.forEach(([n, o], i) => lines.push(i === 0 ? `${o} ${n}\0${caps}\n` : `${o} ${n}\n`));
  return Buffer.concat([pkt(`# service=${service}\n`), FLUSH, ...lines.map((l) => pkt(l)), FLUSH]);
}

async function readBody(req: Request): Promise<Buffer> {
  const b = Buffer.from(await req.arrayBuffer());
  return req.headers.get("content-encoding") === "gzip" ? gunzipSync(b) : b;
}

async function uploadPack(d: Db, body: Buffer): Promise<Response> {
  const { lines } = readPktLines(body);
  const rest = body.toString("latin1");
  const wants: string[] = [];
  let caps = "";
  for (const l of lines) {
    const s = l.toString("utf8").trim();
    if (s.startsWith("want ")) { const [, oid, ...c] = s.split(" "); wants.push(oid); if (c.length) caps = c.join(" "); }
  }
  // Stateless v1 without multi_ack: answer NAK to each round of haves, and send the pack on "done".
  if (!/0009done\n|0008done/.test(rest)) return new Response(pkt("NAK\n"), { headers: { "content-type": "application/x-git-upload-pack-result" } });

  // Every object reachable from the wants. (Haves are ignored: the client gets everything again.)
  const seen = new Set<string>();
  const objs: { type: ObjectType; data: Buffer }[] = [];
  const stack = [...wants];
  while (stack.length) {
    const oid = stack.pop()!;
    if (seen.has(oid)) continue;
    seen.add(oid);
    const o = await getObject(d, oid);
    if (!o) throw new UserError(`missing object ${oid}`, { code: "missing_object" });
    objs.push(o);
    stack.push(...references(o.type, o.data));
  }
  const pack = writePack(objs);
  const sb = caps.includes("side-band-64k");
  const out = sb ? [pkt("NAK\n"), ...sideband(1, pack), FLUSH] : [pkt("NAK\n"), pack];
  return new Response(Buffer.concat(out), { headers: { "content-type": "application/x-git-upload-pack-result" } });
}

async function receivePack(c: { db: Db }, body: Buffer): Promise<Response> {
  const d = c.db;
  const { lines, end } = readPktLines(body);
  const cmds = lines.map((l) => {
    const s = l.toString("utf8").replace(/\n$/, "");
    const [main] = s.split("\0");
    const [oldOid, newOid, name] = main.split(" ");
    return { oldOid, newOid, name };
  });
  const status: string[] = [];
  try {
    // Objects first, in batches: Rivet commits at most 128 MiB of pages in one transaction.
    // A crash between batches leaves only unreferenced objects, which nothing can see.
    const objects = await parsePack(body.subarray(end), (oid) => getObject(d, oid));
    for (let i = 0; i < objects.length;) {
      let bytes = 0;
      const batch: typeof objects = [];
      while (i < objects.length && (batch.length === 0 || bytes + objects[i].data.length < BATCH_BYTES)) {
        bytes += objects[i].data.length + 200;
        batch.push(objects[i++]);
      }
      await (c.db as any).transaction(async (tx: Db) => {
        for (const o of batch) await tx.execute("INSERT OR IGNORE INTO objects (oid, type, data) VALUES (?, ?, ?)", o.oid, o.type, o.data);
      });
      // Test hook: crash tests stop a push here, after some objects and before the refs.
      if (existsSync(PAUSE_FILE)) { console.log(`PAUSED after a batch of ${batch.length} objects`); await new Promise((r) => setTimeout(r, 60_000)); }
    }
    status.push("unpack ok\n");
  } catch (e) {
    status.push(`unpack ${String((e as Error).message).slice(0, 100)}\n`);
    for (const cmd of cmds) status.push(`ng ${cmd.name} unpack failed\n`);
    return report(status);
  }
  // Then the refs, each moved only if it still has the value the client saw.
  await (c.db as any).transaction(async (tx: Db) => {
    for (const cmd of cmds) {
      const cur = (await tx.execute("SELECT oid FROM refs WHERE name = ?", cmd.name))[0]?.oid ?? ZERO;
      if (cur !== cmd.oldOid) { status.push(`ng ${cmd.name} stale info (ref moved)\n`); continue; }
      if (cmd.newOid === ZERO) { await tx.execute("DELETE FROM refs WHERE name = ?", cmd.name); status.push(`ok ${cmd.name}\n`); continue; }
      const have = await tx.execute("SELECT 1 FROM objects WHERE oid = ?", cmd.newOid);
      if (!have.length) { status.push(`ng ${cmd.name} missing object\n`); continue; }
      await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", cmd.name, cmd.newOid);
      status.push(`ok ${cmd.name}\n`);
    }
  });
  return report(status);
}

function report(status: string[]) {
  return new Response(Buffer.concat([...status.map((s) => pkt(s)), FLUSH]), { headers: { "content-type": "application/x-git-receive-pack-result" } });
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
      await d.execute("CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL)");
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

    if (path === "/info/refs") {
      return new Response(advertise(service, await getRefs(c.db), meta), {
        headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
      });
    }
    const body = await readBody(req);
    return service === "git-upload-pack" ? uploadPack(c.db, body) : receivePack(c, body);
  },
  actions: {
    info: async (c) => {
      const meta = await getMeta(c.db);
      const n = await c.db.execute("SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS bytes FROM objects");
      return { key: c.key, ...meta, refs: Object.fromEntries(await getRefs(c.db)), objects: n[0].n, bytes: n[0].bytes, forkChain: c.forkChain };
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
