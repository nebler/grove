// Git's smart HTTP protocol for one repository: fetch (protocol v2, and v1 for old clients)
// and push (v1, which is all git uses for push). Works on a repository's SQLite only.
import { existsSync } from "node:fs";
import { deflateSync, gunzipSync, inflateSync } from "node:zlib";
import {
  type ObjectType, type StoredObject, DELIM, FLUSH, ZERO, hashObject, ingestPack, packStream,
  fit, parseCommit, parseTree, pkt, readPktLines, sideband,
} from "./git.ts";

export type Db = { execute: (sql: string, ...args: unknown[]) => Promise<Record<string, unknown>[]>; transaction?: unknown };
type Tx = (fn: (tx: Db) => Promise<void>) => Promise<void>;

const AGENT = "agent=grove/0.1";
// Well under Rivet's 128 MiB of changed pages per transaction.
const BATCH_BYTES = 8 << 20;
// Test hook: crash tests stop a push here, after some objects and before the refs.
const PAUSE_FILE = "/root/.rivetkit/grove-pause-push";
const READ_BATCH = 400;

// ---- storage ----

export async function getObject(d: Db, oid: string): Promise<{ type: ObjectType; data: Buffer } | null> {
  const r = await d.execute("SELECT type, size, hex(z) AS zh FROM objects WHERE oid = ?", oid);
  return r.length ? { type: r[0].type as ObjectType, data: inflateSync(Buffer.from(r[0].zh as string, "hex"), fit(r[0].size as number)) } : null;
}

export async function putObject(d: Db, type: ObjectType, data: Uint8Array): Promise<string> {
  const oid = hashObject(type, data);
  await d.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", oid, type, data.length, Buffer.from(deflateSync(data, { level: 1, ...fit(data.length) })));
  return oid;
}

/** Loads many stored objects with one query per few hundred. */
async function getMany(d: Db, oids: string[]): Promise<Map<string, StoredObject>> {
  const out = new Map<string, StoredObject>();
  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);
    // RivetKit 3.1.1 returns a BLOB column as a JS array of numbers, which is slow and large;
    // hex() makes SQLite return a string instead, which crosses into JS cheaply.
    const rows = await d.execute(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${part.map(() => "?").join(",")})`, ...part);
    for (const r of rows) out.set(r.oid as string, { oid: r.oid as string, type: r.type as ObjectType, size: r.size as number, z: Buffer.from(r.zh as string, "hex") });
  }
  return out;
}

export async function getRefs(d: Db): Promise<Map<string, string>> {
  const rows = await d.execute("SELECT name, oid FROM refs ORDER BY name");
  return new Map(rows.map((r) => [r.name as string, r.oid as string]));
}

export const fullRef = (b: string) => (b.startsWith("refs/") ? b : `refs/heads/${b}`);

// ---- which objects a fetch sends ----

/**
 * The objects reachable from `wants` that the client doesn't have: commits not reachable from
 * the common `haves`, and trees and blobs not already in the trees of the commits at that border.
 */
async function selectObjects(d: Db, wants: string[], common: string[]): Promise<string[]> {
  // Every commit the client has: the common haves and their ancestors.
  const have = new Set<string>();
  let frontier = common;
  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !have.has(o)));
    const next: string[] = [];
    for (const [oid, o] of objs) {
      if (o.type !== "commit" || have.has(oid)) continue;
      have.add(oid);
      next.push(...parseCommit(inflateSync(o.z, fit(o.size))).parents);
    }
    frontier = next;
  }

  const list: string[] = [];
  const seen = new Set<string>();
  const add = (o: string) => { if (!seen.has(o)) { seen.add(o); list.push(o); return true; } return false; };
  const roots: string[] = [];
  const border = new Set<string>();
  frontier = wants;
  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !seen.has(o) && !have.has(o)));
    const next: string[] = [];
    for (const [oid, o] of objs) {
      if (o.type === "tree") { roots.push(oid); continue; }
      if (!add(oid)) continue;
      if (o.type === "tag") { const m = /^object ([0-9a-f]{40})/.exec(inflateSync(o.z, fit(o.size)).toString("latin1")); if (m) next.push(m[1]); }
      else if (o.type === "commit") {
        const cm = parseCommit(inflateSync(o.z, fit(o.size)));
        roots.push(cm.tree);
        for (const p of cm.parents) (have.has(p) ? border.add(p) : next.push(p));
      }
    }
    frontier = next;
  }

  // Trees and blobs the client already has: everything in the border commits' trees.
  const known = new Set<string>();
  const borderTrees = [...(await getMany(d, [...border])).values()].map((o) => parseCommit(inflateSync(o.z, fit(o.size))).tree);
  await walkTrees(d, borderTrees, (oid) => { if (known.has(oid)) return false; known.add(oid); return true; });
  await walkTrees(d, roots.filter((t) => !known.has(t)), (oid) => !known.has(oid) && add(oid));
  return list;
}

/** Visits trees breadth-first; `visit` returns false to skip an object (and a tree's contents). */
async function walkTrees(d: Db, roots: string[], visit: (oid: string) => boolean) {
  let frontier = roots.filter(visit);
  while (frontier.length) {
    const objs = await getMany(d, frontier);
    const next: string[] = [];
    for (const o of objs.values()) {
      for (const e of parseTree(inflateSync(o.z, fit(o.size)))) {
        if (e.mode === "160000" || !visit(e.oid)) continue;
        if (e.mode === "40000") next.push(e.oid);
      }
    }
    frontier = next;
  }
}

async function* storedObjects(d: Db, oids: string[]): AsyncGenerator<StoredObject> {
  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);
    const objs = await getMany(d, part);
    for (const oid of part) {
      const o = objs.get(oid);
      if (!o) throw new Error(`missing object ${oid}`);
      yield o;
    }
  }
}

/** A side-band-64k stream (band 1) of the pack, then a flush. */
async function* packSection(d: Db, oids: string[]): AsyncGenerator<Buffer> {
  let buf: Buffer[] = [];
  let size = 0;
  let total = 0;
  const t = performance.now();
  for await (const chunk of packStream(oids.length, storedObjects(d, oids))) {
    buf.push(chunk); size += chunk.length; total += chunk.length;
    if (size >= 1 << 20) { yield* sideband(1, Buffer.concat(buf)); buf = []; size = 0; }
  }
  if (size) yield* sideband(1, Buffer.concat(buf));
  yield FLUSH;
  console.log(`FETCH streamed ${oids.length} objects, ${(total / 1048576).toFixed(1)} MiB, in ${Math.round(performance.now() - t)} ms`);
}

function streamResponse(parts: AsyncGenerator<Buffer>, type: string): Response {
  const it = parts[Symbol.asyncIterator]();
  return new Response(new ReadableStream({
    async pull(ctl) {
      const { value, done } = await it.next();
      if (done) ctl.close(); else ctl.enqueue(value);
    },
    async cancel() { await it.return?.(undefined); },
  }), { headers: { "content-type": type } });
}

async function* concat(...parts: (Buffer | AsyncGenerator<Buffer>)[]): AsyncGenerator<Buffer> {
  for (const p of parts) if (Buffer.isBuffer(p)) yield p; else yield* p;
}

// ---- protocol ----

export function advertise(service: string, refs: Map<string, string>, defaultBranch: string, v2: boolean): Buffer {
  const head = [pkt(`# service=${service}\n`), FLUSH];
  if (v2 && service === "git-upload-pack") {
    const caps = ["version 2", AGENT, "ls-refs=unborn", "fetch", "object-format=sha1"];
    return Buffer.concat([...head, ...caps.map((c) => pkt(`${c}\n`)), FLUSH]);
  }
  const caps = service === "git-upload-pack"
    ? `side-band-64k ofs-delta no-progress symref=HEAD:${fullRef(defaultBranch)} ${AGENT}`
    : `report-status delete-refs ofs-delta ${AGENT}`;
  const all: [string, string][] = [];
  const h = refs.get(fullRef(defaultBranch));
  if (service === "git-upload-pack" && h) all.push(["HEAD", h]);
  for (const [n, o] of refs) all.push([n, o]);
  const lines = all.length === 0 ? [`${ZERO} capabilities^{}\0${caps}\n`] : all.map(([n, o], i) => (i === 0 ? `${o} ${n}\0${caps}\n` : `${o} ${n}\n`));
  return Buffer.concat([...head, ...lines.map((l) => pkt(l)), FLUSH]);
}

export async function readBody(req: Request): Promise<Buffer> {
  const b = Buffer.from(await req.arrayBuffer());
  return req.headers.get("content-encoding") === "gzip" ? gunzipSync(b) : b;
}

/** Protocol v2: `command=ls-refs` or `command=fetch`. */
export async function uploadPackV2(d: Db, body: Buffer, defaultBranch: string): Promise<Response> {
  const { lines } = readPktLines(body);
  const i = lines.indexOf(DELIM);
  const head = (i < 0 ? lines : lines.slice(0, i)).map((l) => l.toString("utf8").trim());
  const args = (i < 0 ? [] : lines.slice(i + 1)).map((l) => l.toString("utf8").trim());
  const command = head.find((l) => l.startsWith("command="))?.slice(8);
  const type = "application/x-git-upload-pack-result";

  if (command === "ls-refs") {
    const refs = await getRefs(d);
    const prefixes = args.filter((a) => a.startsWith("ref-prefix ")).map((a) => a.slice(11));
    const wanted = (n: string) => prefixes.length === 0 || prefixes.some((p) => n.startsWith(p));
    const target = fullRef(defaultBranch);
    const out: string[] = [];
    if (wanted("HEAD")) {
      const h = refs.get(target);
      const sym = args.includes("symrefs") ? ` symref-target:${target}` : "";
      if (h) out.push(`${h} HEAD${sym}`);
      else if (args.includes("unborn")) out.push(`unborn HEAD symref-target:${target}`);
    }
    const tags = args.includes("peel") ? await getMany(d, [...refs].filter(([n]) => n.startsWith("refs/tags/")).map(([, o]) => o)) : new Map();
    for (const [n, o] of refs) {
      if (!wanted(n)) continue;
      const t = tags.get(o);
      const m = t?.type === "tag" ? /^object ([0-9a-f]{40})/.exec(inflateSync(t.z, fit(t.size)).toString("latin1")) : null;
      out.push(`${o} ${n}${m ? ` peeled:${m[1]}` : ""}`);
    }
    return new Response(Buffer.concat([...out.map((l) => pkt(`${l}\n`)), FLUSH]), { headers: { "content-type": type } });
  }

  if (command === "fetch") {
    const wants = args.filter((a) => a.startsWith("want ")).map((a) => a.slice(5));
    const haves = args.filter((a) => a.startsWith("have ")).map((a) => a.slice(5));
    const done = args.includes("done");
    const common = [...(await getMany(d, haves)).keys()];
    if (!done) {
      const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];
      if (common.length === 0) return new Response(Buffer.concat([...acks, FLUSH]), { headers: { "content-type": type } });
      acks.push(pkt("ready\n"), DELIM);
      return sendPack(d, wants, common, Buffer.concat(acks), args.includes("include-tag"));
    }
    return sendPack(d, wants, common, Buffer.alloc(0), args.includes("include-tag"));
  }
  return new Response(`unknown command ${command}`, { status: 400 });
}

async function sendPack(d: Db, wants: string[], common: string[], before: Buffer, includeTag: boolean): Promise<Response> {
  const t = performance.now();
  const oids = await selectObjects(d, wants, common);
  if (includeTag) {
    // Annotated tags pointing at objects we send come along (git's "auto-follow").
    const sent = new Set(oids);
    const refs = await getRefs(d);
    const tags = await getMany(d, [...refs].filter(([n]) => n.startsWith("refs/tags/")).map(([, o]) => o));
    for (const [oid, o] of tags) {
      const m = o.type === "tag" ? /^object ([0-9a-f]{40})/.exec(inflateSync(o.z, fit(o.size)).toString("latin1")) : null;
      if (m && sent.has(m[1]) && !sent.has(oid)) { oids.push(oid); sent.add(oid); }
    }
  }
  console.log(`FETCH sending ${oids.length} objects (client had ${common.length} common) selected in ${Math.round(performance.now() - t)} ms`);
  return streamResponse(concat(before, pkt("packfile\n"), packSection(d, oids)), "application/x-git-upload-pack-result");
}

/** Protocol v1 (old clients): no negotiation, so the whole history is sent. */
export async function uploadPackV1(d: Db, body: Buffer): Promise<Response> {
  const { lines } = readPktLines(body);
  const wants = lines.map((l) => l.toString("utf8").trim()).filter((s) => s.startsWith("want ")).map((s) => s.split(" ")[1]);
  const type = "application/x-git-upload-pack-result";
  if (!/0009done\n|0008done/.test(body.toString("latin1"))) return new Response(pkt("NAK\n"), { headers: { "content-type": type } });
  const oids = await selectObjects(d, wants, []);
  console.log(`FETCH (v1) sending ${oids.length} objects`);
  return streamResponse(concat(pkt("NAK\n"), packSection(d, oids)), type);
}

/** Push: objects first, in batches; then each ref moves only if it still has the value the client saw. */
export async function receivePack(d: Db, transaction: Tx, body: Buffer): Promise<Response> {
  const { lines, end } = readPktLines(body);
  const cmds = lines.map((l) => {
    const [oldOid, newOid, name] = l.toString("utf8").replace(/\n$/, "").split("\0")[0].split(" ");
    return { oldOid, newOid, name };
  });
  const status: string[] = [];
  const t = performance.now();
  try {
    let batch: StoredObject[] = [];
    let bytes = 0;
    let batches = 0;
    const flush = async () => {
      if (!batch.length) return;
      const b = batch; batch = []; bytes = 0;
      await transaction(async (tx) => {
        for (const o of b) await tx.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", o.oid, o.type, o.size, o.z);
      });
      batches++;
      const m = process.memoryUsage();
      console.log(`PUSH batch ${batches}: ${b.length} objects; rss ${Math.round(m.rss / 1048576)} heap ${Math.round(m.heapUsed / 1048576)} external ${Math.round(m.external / 1048576)} MiB`);
      if (existsSync(PAUSE_FILE)) { console.log(`PAUSED after a batch of ${b.length} objects`); await new Promise((r) => setTimeout(r, 60_000)); }
    };
    const n = await ingestPack(body.subarray(end), (oid) => getObject(d, oid), async (o) => {
      batch.push(o); bytes += o.z.length + 100;
      if (bytes >= BATCH_BYTES) await flush();
    });
    await flush();
    const m = process.memoryUsage();
    const mb = (x: number) => Math.round(x / 1048576);
    console.log(`PUSH stored ${n} objects in ${batches} transactions, ${Math.round(performance.now() - t)} ms; node rss ${mb(m.rss)} heap ${mb(m.heapUsed)}/${mb(m.heapTotal)} external ${mb(m.external)} arrayBuffers ${mb(m.arrayBuffers)} MiB`);
    status.push("unpack ok\n");
  } catch (e) {
    status.push(`unpack ${String((e as Error).message).slice(0, 100)}\n`);
    for (const cmd of cmds) status.push(`ng ${cmd.name} unpack failed\n`);
    return report(status);
  }
  await transaction(async (tx) => {
    for (const cmd of cmds) {
      const cur = (await tx.execute("SELECT oid FROM refs WHERE name = ?", cmd.name))[0]?.oid ?? ZERO;
      if (cur !== cmd.oldOid) { status.push(`ng ${cmd.name} stale info (ref moved)\n`); continue; }
      if (cmd.newOid === ZERO) { await tx.execute("DELETE FROM refs WHERE name = ?", cmd.name); status.push(`ok ${cmd.name}\n`); continue; }
      if (!(await tx.execute("SELECT 1 FROM objects WHERE oid = ?", cmd.newOid)).length) { status.push(`ng ${cmd.name} missing object\n`); continue; }
      await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", cmd.name, cmd.newOid);
      status.push(`ok ${cmd.name}\n`);
    }
  });
  return report(status);
}

function report(status: string[]) {
  return new Response(Buffer.concat([...status.map((s) => pkt(s)), FLUSH]), { headers: { "content-type": "application/x-git-receive-pack-result" } });
}
