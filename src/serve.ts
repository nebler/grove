// Git's smart HTTP protocol for one repository: fetch (protocol v2, and v1 for old clients)
// and push (v1, which is all git uses for push). Works on a repository's SQLite only.
import { existsSync } from "node:fs";
import { deflateSync, gunzipSync, inflateSync } from "node:zlib";
import {
  type ObjectType, type PackEntry, type Resolved, type StoredDelta, type StoredObject, DELIM, FLUSH, ZERO, PackLimitError, hashObject,
  ingestPack, packStream, fit, parseCommit, parseTree, pkt, readPktLines, sideband, tagTarget,
} from "./git.ts";
import { type Sql, marks } from "./sql.ts";

const AGENT = "agent=grove/0.1";

// Cloudflare Artifacts' limits: all the data of one push, objects in one push, one file.
export const MAX_PUSH_BYTES = 64 << 20;
export const MAX_FILE_BYTES = 32 << 20;
const LIMITS = { maxObjects: 50_000, maxObjectBytes: MAX_FILE_BYTES };

// Well under Rivet's 128 MiB of changed pages per transaction.
const BATCH_BYTES = 8 << 20;

// Test hook: crash tests stop a push here, after some objects and before the refs.
const PAUSE_FILE = "/root/.rivetkit/grove-pause-push";
const READ_BATCH = 400;

// Longest delta chain we send, as git's pack.depth: chains grow with each push that deltas
// against what the server had, and a client resolves each link.
const MAX_DEPTH = 50;

// RivetKit 3.1.1 returns a BLOB column as a JS array of numbers, which is slow and large;
// hex() makes SQLite return a string instead, which crosses into JS cheaply.
type ObjectRow = { oid: string; type: ObjectType; size: number; zh: string };

type DeltaRow = { oid: string; base: string; size: number; zh: string };

// ---- storage ----

export async function getObject(d: Sql, oid: string): Promise<Resolved | null> {
  const [r] = await d.execute<ObjectRow>("SELECT type, size, hex(z) AS zh FROM objects WHERE oid = ?", oid);

  return r ? { type: r.type, data: inflateSync(Buffer.from(r.zh, "hex"), fit(r.size)) } : null;
}

export async function putObject(d: Sql, type: ObjectType, data: Uint8Array): Promise<string> {
  const oid = hashObject(type, data);
  const z = deflateSync(data, { level: 1, ...fit(data.length) });

  await d.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", oid, type, data.length, z);

  return oid;
}

/** Loads many stored objects with one query per few hundred. */
async function getMany(d: Sql, oids: string[]): Promise<Map<string, StoredObject>> {
  const out = new Map<string, StoredObject>();

  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);
    const rows = await d.execute<ObjectRow>(`SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) out.set(r.oid, { oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.zh, "hex") });
  }

  return out;
}

const inflate = (o: StoredObject) => inflateSync(o.z, fit(o.size));

export async function getRefs(d: Sql): Promise<Map<string, string>> {
  const rows = await d.execute<{ name: string; oid: string }>("SELECT name, oid FROM refs ORDER BY name");

  return new Map(rows.map((r) => [r.name, r.oid]));
}

export const fullRef = (b: string) => (b.startsWith("refs/") ? b : `refs/heads/${b}`);

// ---- which objects a fetch sends ----

/** Every commit the client has: the common haves and their ancestors. */
async function commitsHad(d: Sql, common: string[]): Promise<Set<string>> {
  const have = new Set<string>();
  let frontier = common;

  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !have.has(o)));
    const next: string[] = [];

    for (const [oid, o] of objs) {
      if (o.type !== "commit" || have.has(oid)) continue;

      have.add(oid);
      next.push(...parseCommit(inflate(o)).parents);
    }

    frontier = next;
  }

  return have;
}

/**
 * The objects reachable from `wants` that the client doesn't have: commits not reachable from
 * the common `haves`, and trees and blobs not already in the trees of the commits at that border.
 */
async function selectObjects(d: Sql, wants: string[], common: string[]): Promise<{ oids: string[]; known: Set<string> }> {
  const have = await commitsHad(d, common);
  const list: string[] = [];
  const seen = new Set<string>();

  const add = (o: string) => {
    if (seen.has(o)) return false;

    seen.add(o);
    list.push(o);

    return true;
  };

  const roots: string[] = [];
  const border = new Set<string>();
  let frontier = wants;

  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !seen.has(o) && !have.has(o)));
    const next: string[] = [];

    for (const [oid, o] of objs) {
      if (o.type === "tree") {
        roots.push(oid);
        continue;
      }

      if (!add(oid)) continue;

      if (o.type === "tag") {
        const target = tagTarget(inflate(o));

        if (target) next.push(target);
      } else if (o.type === "commit") {
        const cm = parseCommit(inflate(o));

        roots.push(cm.tree);

        for (const p of cm.parents) {
          if (have.has(p)) border.add(p);
          else next.push(p);
        }
      }
    }

    frontier = next;
  }

  // Trees and blobs the client already has: everything in the border commits' trees.
  const known = new Set<string>();
  const borderTrees = [...(await getMany(d, [...border])).values()].map((o) => parseCommit(inflate(o)).tree);

  await walkTrees(d, borderTrees, (oid) => {
    if (known.has(oid)) return false;

    known.add(oid);

    return true;
  });
  await walkTrees(d, roots.filter((t) => !known.has(t)), (oid) => !known.has(oid) && add(oid));

  return { oids: list, known };
}

/** Visits trees breadth-first; `visit` returns false to skip an object (and a tree's contents). */
async function walkTrees(d: Sql, roots: string[], visit: (oid: string) => boolean) {
  let frontier = roots.filter(visit);

  while (frontier.length) {
    const objs = await getMany(d, frontier);
    const next: string[] = [];

    for (const o of objs.values()) {
      for (const e of parseTree(inflate(o))) {
        if (e.mode === "160000" || !visit(e.oid)) continue;

        if (e.mode === "40000") next.push(e.oid);
      }
    }

    frontier = next;
  }
}

/** What the client said it accepts in a pack. */
export interface PackOptions {
  ofs: boolean;
  thin: boolean;
}

/** Which objects go as deltas, and against what. */
async function deltaBases(d: Sql, oids: string[], known: Set<string>, thin: boolean): Promise<Map<string, string>> {
  const sending = new Set(oids);
  const base = new Map<string, string>();

  for (let i = 0; i < oids.length; i += READ_BATCH) {
    const part = oids.slice(i, i + READ_BATCH);
    const rows = await d.execute<{ oid: string; base: string }>(`SELECT oid, base FROM deltas WHERE oid IN (${marks(part.length)})`, ...part);

    for (const r of rows) {
      if (sending.has(r.base) || (thin && known.has(r.base))) base.set(r.oid, r.base);
    }
  }

  return base;
}

/** Cuts chains longer than MAX_DEPTH, and loops, by sending a link whole. */
function cutChains(oids: string[], sending: Set<string>, base: Map<string, string>) {
  const depth = new Map<string, number>();

  for (const oid of oids) {
    const chain: string[] = [];
    const onChain = new Set<string>();
    let cur = oid;

    while (!depth.has(cur)) {
      const b = base.get(cur);

      if (b === undefined) {
        depth.set(cur, 0);
        break;
      }

      if (!sending.has(b)) {
        depth.set(cur, 1);
        break;
      }

      if (b === cur || onChain.has(b)) {
        base.delete(cur);
        depth.set(cur, 0);
        break;
      }

      chain.push(cur);
      onChain.add(cur);
      cur = b;
    }

    for (const o of chain.toReversed()) {
      const b = base.get(o);
      const n = (b === undefined ? -1 : (depth.get(b) ?? 0)) + 1;

      if (n > MAX_DEPTH) {
        base.delete(o);
        depth.set(o, 0);
      } else depth.set(o, n);
    }
  }
}

/**
 * Which objects go as deltas, and in what order. An object goes as the delta it was pushed as
 * when its base is in this pack (sent first) or, in a thin pack, already on the client; chains
 * longer than MAX_DEPTH are cut by sending a link whole. A loop of deltas (possible only after
 * gc removed a base and a later push brought it back as a delta) is cut the same way.
 */
async function planPack(d: Sql, oids: string[], known: Set<string>, thin: boolean): Promise<{ order: string[]; base: Map<string, string> }> {
  const sending = new Set(oids);
  const base = await deltaBases(d, oids, known, thin);

  cutChains(oids, sending, base);

  // Bases before their deltas: each object after the chain of in-pack bases under it.
  const order: string[] = [];
  const placed = new Set<string>();

  const inPackBase = (o: string) => {
    const b = base.get(o);

    return b !== undefined && sending.has(b) ? b : undefined;
  };

  for (const oid of oids) {
    const chain: string[] = [];

    for (let cur: string | undefined = oid; cur !== undefined && !placed.has(cur); cur = inPackBase(cur)) chain.push(cur);

    for (const o of chain.toReversed()) {
      placed.add(o);
      order.push(o);
    }
  }

  return { order, base };
}

/** Loads the stored deltas for `oids`. */
async function getDeltas(d: Sql, oids: string[]): Promise<Map<string, StoredDelta>> {
  const out = new Map<string, StoredDelta>();

  if (!oids.length) return out;

  const rows = await d.execute<DeltaRow>(`SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid IN (${marks(oids.length)})`, ...oids);

  for (const r of rows) out.set(r.oid, { base: r.base, size: r.size, z: Buffer.from(r.zh, "hex") });

  return out;
}

async function* packEntries(d: Sql, order: string[], base: Map<string, string>): AsyncGenerator<PackEntry> {
  for (let i = 0; i < order.length; i += READ_BATCH) {
    const part = order.slice(i, i + READ_BATCH);
    const objs = await getMany(d, part.filter((o) => !base.has(o)));
    const deltas = await getDeltas(d, part.filter((o) => base.has(o)));

    for (const oid of part) {
      const dl = deltas.get(oid);

      if (dl) {
        yield { oid, ...dl };
        continue;
      }

      const o = objs.get(oid);

      if (!o) throw new Error(`missing object ${oid}`);

      yield o;
    }
  }
}

/** A side-band-64k stream (band 1) of the pack, then a flush. */
async function* packSection(d: Sql, oids: string[], known: Set<string>, opts: PackOptions): AsyncGenerator<Buffer> {
  let buf: Buffer[] = [];
  let size = 0;
  let total = 0;
  const t = performance.now();
  const { order, base } = await planPack(d, oids, known, opts.thin);

  for await (const chunk of packStream(order.length, packEntries(d, order, base), opts.ofs)) {
    buf.push(chunk);
    size += chunk.length;
    total += chunk.length;

    if (size >= 1 << 20) {
      yield* sideband(1, Buffer.concat(buf));
      buf = [];
      size = 0;
    }
  }

  if (size) yield* sideband(1, Buffer.concat(buf));

  yield FLUSH;
  console.log(`FETCH streamed ${oids.length} objects (${base.size} as deltas), ${(total / 1048576).toFixed(1)} MiB, in ${Math.round(performance.now() - t)} ms`);
}

function streamResponse(parts: AsyncGenerator<Buffer>, type: string): Response {
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const { value, done } = await parts.next();

      if (done) ctl.close();
      else ctl.enqueue(value);
    },
    async cancel() {
      await parts.return(undefined);
    },
  });

  return new Response(body, { headers: { "content-type": type } });
}

async function* concat(...parts: (Buffer | AsyncGenerator<Buffer>)[]): AsyncGenerator<Buffer> {
  for (const p of parts) {
    if (Buffer.isBuffer(p)) yield p;
    else yield* p;
  }
}

/** A Response with a Buffer body (Response's types want an ArrayBuffer-backed view). */
const bytes = (b: Buffer, init?: ResponseInit) => new Response(new Uint8Array(b), init);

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

export interface Body {
  body: Buffer;
  tooLarge: boolean;
}

/**
 * Reads a request body, keeping at most `max` bytes. Past that the rest is read and dropped,
 * so the client still gets our answer (git reports it) rather than a broken connection.
 */
export async function readBody(req: Request, max = Infinity): Promise<Body> {
  const parts: Buffer[] = [];
  let n = 0;
  let tooLarge = false;

  if (req.body) {
    for await (const chunk of req.body) {
      n += chunk.length;

      if (n > max) tooLarge = true;
      else parts.push(Buffer.from(chunk));
    }
  }

  const b = Buffer.concat(parts);

  if (tooLarge || req.headers.get("content-encoding") !== "gzip") return { body: b, tooLarge };

  const body = max === Infinity ? gunzipSync(b) : gunzipSync(b, { maxOutputLength: max + 1 });

  return { body, tooLarge: body.length > max };
}

const UPLOAD_RESULT = "application/x-git-upload-pack-result";
const prefixed = (lines: string[], prefix: string) => lines.flatMap((l) => (l.startsWith(prefix) ? [l.slice(prefix.length)] : []));

/** `ls-refs`: the refs, HEAD as a symref, and peeled tags if asked. */
async function lsRefs(d: Sql, args: string[], defaultBranch: string): Promise<Response> {
  const refs = await getRefs(d);
  const prefixes = prefixed(args, "ref-prefix ");
  const wanted = (n: string) => prefixes.length === 0 || prefixes.some((p) => n.startsWith(p));
  const target = fullRef(defaultBranch);
  const out: string[] = [];

  if (wanted("HEAD")) {
    const h = refs.get(target);
    const sym = args.includes("symrefs") ? ` symref-target:${target}` : "";

    if (h) out.push(`${h} HEAD${sym}`);
    else if (args.includes("unborn")) out.push(`unborn HEAD symref-target:${target}`);
  }

  const tags = args.includes("peel") ? await getMany(d, tagOids(refs)) : new Map<string, StoredObject>();

  for (const [n, o] of refs) {
    if (!wanted(n)) continue;

    const t = tags.get(o);
    const peeled = t?.type === "tag" ? tagTarget(inflate(t)) : null;

    out.push(`${o} ${n}${peeled ? ` peeled:${peeled}` : ""}`);
  }

  return bytes(Buffer.concat([...out.map((l) => pkt(`${l}\n`)), FLUSH]), { headers: { "content-type": UPLOAD_RESULT } });
}

const tagOids = (refs: Map<string, string>) => [...refs].flatMap(([n, o]) => (n.startsWith("refs/tags/") ? [o] : []));

/** Protocol v2: `command=ls-refs` or `command=fetch`. */
export async function uploadPackV2(d: Sql, body: Buffer, defaultBranch: string): Promise<Response> {
  const { lines } = readPktLines(body);
  const i = lines.indexOf(DELIM);
  const head = (i < 0 ? lines : lines.slice(0, i)).map((l) => l.toString("utf8").trim());
  const args = (i < 0 ? [] : lines.slice(i + 1)).map((l) => l.toString("utf8").trim());
  const command = prefixed(head, "command=")[0];

  if (command === "ls-refs") return lsRefs(d, args, defaultBranch);

  if (command === "fetch") {
    const wants = prefixed(args, "want ");
    const haves = prefixed(args, "have ");
    const common = [...(await getMany(d, haves)).keys()];
    const includeTag = args.includes("include-tag");

    if (args.includes("done")) return sendPack(d, wants, common, Buffer.alloc(0), includeTag, packOptions(args));

    const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];

    if (common.length === 0) return bytes(Buffer.concat([...acks, FLUSH]), { headers: { "content-type": UPLOAD_RESULT } });

    acks.push(pkt("ready\n"), DELIM);

    return sendPack(d, wants, common, Buffer.concat(acks), includeTag, packOptions(args));
  }

  return new Response(`unknown command ${command}`, { status: 400 });
}

const packOptions = (args: string[]): PackOptions => ({ ofs: args.includes("ofs-delta"), thin: args.includes("thin-pack") });

async function sendPack(d: Sql, wants: string[], common: string[], before: Buffer, includeTag: boolean, opts: PackOptions): Promise<Response> {
  const t = performance.now();
  const { oids, known } = await selectObjects(d, wants, common);

  if (includeTag) {
    // Annotated tags pointing at objects we send come along (git's "auto-follow").
    const sent = new Set(oids);
    const tags = await getMany(d, tagOids(await getRefs(d)));

    for (const [oid, o] of tags) {
      const target = o.type === "tag" ? tagTarget(inflate(o)) : null;

      if (target && sent.has(target) && !sent.has(oid)) {
        oids.push(oid);
        sent.add(oid);
      }
    }
  }

  console.log(`FETCH sending ${oids.length} objects (client had ${common.length} common) selected in ${Math.round(performance.now() - t)} ms`);

  return streamResponse(concat(before, pkt("packfile\n"), packSection(d, oids, known, opts)), UPLOAD_RESULT);
}

/** Protocol v1 (old clients): no negotiation, so the whole history is sent. */
export async function uploadPackV1(d: Sql, body: Buffer): Promise<Response> {
  const { lines } = readPktLines(body);
  const text = lines.map((l) => l.toString("utf8").trim());
  const wants = prefixed(text, "want ").flatMap((s) => s.split(" ").slice(0, 1));

  if (!/0009done\n|0008done/.test(body.toString("latin1"))) return bytes(pkt("NAK\n"), { headers: { "content-type": UPLOAD_RESULT } });

  const { oids, known } = await selectObjects(d, wants, []);
  // v1 puts the client's capabilities after the first want; we don't advertise thin-pack there.
  const caps = text[0]?.split(" ").slice(2) ?? [];

  console.log(`FETCH (v1) sending ${oids.length} objects`);

  return streamResponse(concat(pkt("NAK\n"), packSection(d, oids, known, { ofs: caps.includes("ofs-delta"), thin: false })), UPLOAD_RESULT);
}

interface RefCommand {
  oldOid: string;
  newOid: string;
  name: string;
}

function parseCommands(lines: Buffer[]): RefCommand[] {
  return lines.map((l) => {
    const [oldOid = "", newOid = "", name = ""] = (l.toString("utf8").replace(/\n$/, "").split("\0")[0] ?? "").split(" ");

    return { oldOid, newOid, name };
  });
}

export interface PushResult {
  res: Response;
  /** False when objects may have been stored that no ref reaches (a gc's job). */
  clean: boolean;
}

/** Stores the pack's objects in transactions of about BATCH_BYTES; returns how many. */
async function storePack(d: Sql, pack: Buffer): Promise<number> {
  const t = performance.now();
  let batch: { o: StoredObject; delta: StoredDelta | undefined }[] = [];
  let size = 0;
  let batches = 0;

  const flush = async () => {
    if (!batch.length) return;

    const b = batch;

    batch = [];
    size = 0;
    await d.transaction(async (tx) => {
      for (const { o, delta } of b) {
        await tx.execute("INSERT OR IGNORE INTO objects (oid, type, size, z) VALUES (?, ?, ?, ?)", o.oid, o.type, o.size, o.z);

        if (delta) await tx.execute("INSERT OR IGNORE INTO deltas (oid, base, size, z) VALUES (?, ?, ?, ?)", o.oid, delta.base, delta.size, delta.z);
      }
    });
    batches++;
    console.log(`PUSH batch ${batches}: ${b.length} objects; ${memory()}`);

    if (existsSync(PAUSE_FILE)) {
      console.log(`PAUSED after a batch of ${b.length} objects`);
      await new Promise((r) => setTimeout(r, 60_000));
    }
  };

  const n = await ingestPack(pack, (oid) => getObject(d, oid), async (o, delta) => {
    batch.push({ o, delta });
    size += o.z.length + (delta?.z.length ?? 0) + 150;

    if (size >= BATCH_BYTES) await flush();
  }, LIMITS);

  await flush();
  console.log(`PUSH stored ${n} objects in ${batches} transactions, ${Math.round(performance.now() - t)} ms; ${memory()}`);

  return n;
}

function memory(): string {
  const m = process.memoryUsage();
  const mb = (x: number) => Math.round(x / 1048576);

  return `node rss ${mb(m.rss)} heap ${mb(m.heapUsed)}/${mb(m.heapTotal)} external ${mb(m.external)} arrayBuffers ${mb(m.arrayBuffers)} MiB`;
}

/** Moves each ref only if it still has the value the client saw; one line of status per ref. */
async function moveRefs(d: Sql, cmds: RefCommand[]): Promise<string[]> {
  return d.transaction(async (tx) => {
    const status: string[] = [];

    for (const cmd of cmds) {
      const [cur] = await tx.execute<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", cmd.name);

      if ((cur?.oid ?? ZERO) !== cmd.oldOid) {
        status.push(`ng ${cmd.name} stale info (ref moved)\n`);
        continue;
      }

      if (cmd.newOid === ZERO) {
        await tx.execute("DELETE FROM refs WHERE name = ?", cmd.name);
        status.push(`ok ${cmd.name}\n`);
        continue;
      }

      if (!(await tx.execute("SELECT 1 FROM objects WHERE oid = ?", cmd.newOid)).length) {
        status.push(`ng ${cmd.name} missing object\n`);
        continue;
      }

      await tx.execute("INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid", cmd.name, cmd.newOid);
      status.push(`ok ${cmd.name}\n`);
    }

    return status;
  });
}

/** Push: objects first, in batches; then each ref moves only if it still has the value the client saw. */
export async function receivePack(d: Sql, body: Buffer, tooLarge = false): Promise<PushResult> {
  const { lines, end } = readPktLines(body);
  const cmds = parseCommands(lines);

  const refuse = (why: string, clean: boolean) => ({
    res: report([`unpack ${why}\n`, ...cmds.map((cmd) => `ng ${cmd.name} ${clean ? why : "unpack failed"}\n`)]),
    clean,
  });

  if (tooLarge) return refuse(`push is over the limit of ${MAX_PUSH_BYTES >> 20} MiB`, true);

  try {
    await storePack(d, body.subarray(end));
  } catch (e) {
    // Limits are checked before the first object is stored: nothing to collect.
    if (e instanceof PackLimitError) return refuse(e.message, true);

    return refuse(String(e instanceof Error ? e.message : e).slice(0, 100), false);
  }

  const status = ["unpack ok\n", ...(await moveRefs(d, cmds))];

  return { res: report(status), clean: status.every((s) => !s.startsWith("ng ")) };
}

// ---- copying a repository (a fork past Rivet's fork depth) ----

const EXPORT_BYTES = 4 << 20;
const TYPE_CODE = { commit: 1, tree: 2, blob: 3, tag: 4 } as const satisfies Record<ObjectType, number>;
const CODE_TYPE = new Map<number, ObjectType>([[1, "commit"], [2, "tree"], [3, "blob"], [4, "tag"]]);

/** A row of `objects` (with `type`) or `deltas` (with `base`) as it travels in an export page. */
export type ExportRow = StoredObject | (StoredDelta & { oid: string });

/**
 * One page of `objects` or `deltas` rows with oids after `after`, in oid order, about
 * EXPORT_BYTES long: per row the oid (20 bytes), a type code (0 for a delta row, then its base's
 * 20 bytes), the size and the compressed length (4 bytes each), and the compressed bytes.
 */
export async function exportPage(d: Sql, table: "objects" | "deltas", after: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  let cursor = after;

  while (size < EXPORT_BYTES) {
    const rows: ExportRow[] = table === "objects"
      ? (await d.execute<ObjectRow>("SELECT oid, type, size, hex(z) AS zh FROM objects WHERE oid > ? ORDER BY oid LIMIT 100", cursor))
        .map((r) => ({ oid: r.oid, type: r.type, size: r.size, z: Buffer.from(r.zh, "hex") }))
      : (await d.execute<DeltaRow>("SELECT oid, base, size, hex(z) AS zh FROM deltas WHERE oid > ? ORDER BY oid LIMIT 100", cursor))
        .map((r) => ({ oid: r.oid, base: r.base, size: r.size, z: Buffer.from(r.zh, "hex") }));

    if (!rows.length) break;

    for (const r of rows) {
      const head = Buffer.alloc("base" in r ? 49 : 29);

      head.write(r.oid, 0, "hex");

      if ("base" in r) head.write(r.base, 21, "hex");
      else head.writeUInt8(TYPE_CODE[r.type], 20);

      head.writeUInt32BE(r.size, head.length - 8);
      head.writeUInt32BE(r.z.length, head.length - 4);
      parts.push(head, r.z);
      size += head.length + r.z.length;
      cursor = r.oid;
    }
  }

  return Buffer.concat(parts);
}

export function parseExportPage(b: Buffer): ExportRow[] {
  const out: ExportRow[] = [];
  let p = 0;

  while (p < b.length) {
    const oid = b.subarray(p, p + 20).toString("hex");
    const code = b.readUInt8(p + 20);

    p += 21;

    const base = code === 0 ? b.subarray(p, p + 20).toString("hex") : undefined;

    if (base !== undefined) p += 20;

    const size = b.readUInt32BE(p);
    const zlen = b.readUInt32BE(p + 4);

    p += 8;

    const z = Buffer.from(b.subarray(p, p + zlen));
    const type = CODE_TYPE.get(code);

    p += zlen;

    if (base !== undefined) out.push({ oid, base, size, z });
    else if (type !== undefined) out.push({ oid, type, size, z });
    else throw new Error(`bad export row type ${code}`);
  }

  return out;
}

function report(status: string[]) {
  return bytes(Buffer.concat([...status.map((s) => pkt(s)), FLUSH]), { headers: { "content-type": "application/x-git-receive-pack-result" } });
}
