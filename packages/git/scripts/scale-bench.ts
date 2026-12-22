import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { promisify } from "node:util";
import { Repository, type Row, type Sql, type SqlValue, defaultLimits, silent } from "grove-store";
import { gitHttp } from "../src/git-http.js";
import { pushMeter } from "../../store/src/meter.js";

const run = promisify(execFile);
const [kind = "agent", dir = "/tmp/grove-scale"] = process.argv.slice(2);
const MIB = 2 ** 20;
let seed = 1;

const rand = (n: number) => { seed = (seed * 48271) % 2147483647;

 return seed % n; };

const words = (n: number) => Array.from({ length: n }, () => createHash("md5").update(String(rand(1e9))).digest("hex").slice(0, 3 + rand(8))).join(" ");
const lines = (n: number) => Array.from({ length: n }, () => words(3 + rand(8)));

const noise = (bytes: number) => { const b = Buffer.alloc(bytes);

 for (let i = 0; i + 4 <= bytes; i += 4) b.writeUInt32LE(rand(2147483646), i);

 return b; };

interface Pushes { pushes: { to: string; ref: string; from: string | undefined }[]; read: string }

async function made(name: string): Promise<{ git: string; history: Pushes }> {
  const git = `${dir}/${name}.git`;
  rmSync(git, { recursive: true, force: true });
  await run("git", ["init", "-q", "--bare", "-b", "main", git]);
  const child = spawn("git", ["-C", git, "fast-import", "--quiet", "--export-marks=" + git + "/marks"], { stdio: ["pipe", "inherit", "inherit"] });
  const done = new Promise<void>((ok, no) => child.on("exit", (c) => (c ? no(new Error("fast-import")) : ok())));
  let mark = 0;
  const commits: { mark: number; ref: string; from: number | undefined }[] = [];
  const write = async (b: string | Buffer) => { if (!child.stdin.write(b)) await new Promise((r) => child.stdin.once("drain", r)); };

  const commit = async (files: [string, string | Buffer][], ref = "refs/heads/main", from?: number) => {
    const m = ++mark;
    await write(`commit ${ref}\nmark :${m}\ncommitter t <t@t> ${1700000000 + m} +0000\ndata 1\nc\n${from ? `from :${from}\n` : ""}`);

    for (const [p, c] of files) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);

      await write(`M 100644 inline ${p}\ndata ${b.length}\n`);
      await write(b);
      await write("\n");
    }

    commits.push({ mark: m, ref, from });

    return m;
  };

  const texts = new Map<string, string[]>();

  const edit = (p: string): [string, string] => { const t = texts.get(p) ?? [];

 for (let i = 0; i < 3; i++) t[rand(t.length)] = words(6);

 if (rand(3) === 0) t.splice(rand(t.length), 0, words(6));

 return [p, t.join("\n") + "\n"]; };

  const start = (n: number, size: number) => { const out: [string, string][] = [];

 for (let i = 0; i < n; i++) { const p = `src/d${i % 20}/e${i % 7}/f${i}.ts`; const l = lines(size); texts.set(p, l); out.push([p, l.join("\n") + "\n"]); }

 return out; };

  let read = "src/d0/e0/f0.ts";

  if (name === "agent") { await commit(start(300, 120));

 for (let i = 0; i < 1500; i++) { const n = 1 + rand(3); await commit([...new Set(Array.from({ length: n }, () => { const k = rand(3) ? rand(12) : rand(300);

 return `src/d${k % 20}/e${k % 7}/f${k}.ts`; }))].map(edit)); } }
  else if (name === "manyfiles") { const f: [string, string][] = [];

 for (let i = 0; i < 30000; i++) { const p = `p${i % 60}/d${i % 11}/f${i}.ts`; const l = lines(12); texts.set(p, l); f.push([p, l.join("\n") + "\n"]); }

 await commit(f);

 for (let i = 0; i < 150; i++) await commit([edit(`p1/d1/f${1 + 660 * rand(40)}.ts`)]); read = "p1/d1/f1.ts"; }
  else if (name === "bigtext") { texts.set("data.json", lines(70000)); await commit([["data.json", (texts.get("data.json") ?? []).join("\n") + "\n"], ["README.md", "x\n"]]);

 for (let i = 0; i < 150; i++) await commit([edit("data.json")]); read = "data.json"; }
  else if (name === "binaries") { for (let i = 0; i < 40; i++) await commit([[`assets/a${i % 10}.bin`, noise(4 * MIB)]]); read = "assets/a0.bin"; }
  else if (name === "branches") { const base = await commit(start(200, 100)); let tip = base;

 for (let i = 0; i < 1000; i++) { if (i % 10 === 0) tip = await commit([edit("src/d0/e0/f0.ts")], "refs/heads/main", tip); await commit([edit(`src/d${rand(20)}/e0/f0.ts`)].map(([, c]) => ["src/d1/e1/f1.ts", c]), `refs/heads/agent-${i}`, tip); } }

  child.stdin.end("done\n"); await done;

  const oid = new Map((await run("cat", [git + "/marks"], { maxBuffer: 1 << 28 })).stdout.trim().split("\n").map((l) => { const [m = "", o = ""] = l.slice(1).split(" ");

 return [Number(m), o] as const; }));

  const last = new Map<string, string>();

  return { git, history: { read, pushes: commits.map((c) => { const from = last.get(c.ref); const to = oid.get(c.mark) ?? ""; last.set(c.ref, to);

 return { to, ref: c.ref, from }; }) } };
}

function store(file: string) {
  const db = new DatabaseSync(file); db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF");
  const kept = new Map<string, StatementSync>(); const count = { n: 0 };

  const ex = async (q: string, p: SqlValue[]) => { count.n++; let s = kept.get(q);

 if (!s) kept.set(q, (s = db.prepare(q)));

 // SAFETY: node:sqlite returns values Row covers, and the caller names the columns.
 return s.all(...p) as Row[]; };

  let queue: Promise<unknown> = Promise.resolve();

  const queued = <T>(f: () => Promise<T>): Promise<T> => { const d = queue.then(f); queue = d.catch(() => undefined);

 return d; };

  // SAFETY: node:sqlite returns values Row covers, and the caller names the columns.
  const inside: Sql = { execute: <R extends Row>(q: string, ...p: SqlValue[]) => ex(q, p) as Promise<R[]>, transaction: (f) => f(inside) };

  // SAFETY: node:sqlite returns values Row covers, and the caller names the columns.
  const sql: Sql = { execute: <R extends Row>(q: string, ...p: SqlValue[]) => queued(() => ex(q, p) as Promise<R[]>), transaction: (f) => queued(async () => { db.exec("BEGIN");

 try { const r = await f(inside); db.exec("COMMIT");

 return r; } catch (e) { db.exec("ROLLBACK"); throw e; } }) };

  return { db, sql, count };
}

const avg = (a: number[]) => +(a.reduce((x, y) => x + y, 0) / Math.max(1, a.length)).toFixed(1);

mkdirSync(dir, { recursive: true });

const file = `${dir}/${kind}-${process.pid}.db`;
const { git, history: s } = await made(kind);
const { db, sql, count } = store(file);
const opts = { limits: defaultLimits, log: silent };
const repo = new Repository(sql, opts);

 await repo.migrate();

const times: number[] = [], stmts: number[] = [], work: number[] = []; let mainTip = ""; const began = performance.now(); let refused = 0;

for (const p of s.pushes) {
  const not = [p.from, p.ref === "refs/heads/main" ? undefined : mainTip].flatMap((x) => (x ? [`^${x}`] : [])).join("\n");
  const child = spawn("git", ["-C", git, "pack-objects", "--revs", "--thin", "--stdout", "-q", "--delta-base-offset"]); child.stdin.end(`${p.to}\n${not}\n`);
  const parts: Buffer[] = [];

 for await (const c of child.stdout) parts.push(Buffer.from(c));
  const body = Buffer.concat(parts); const meter = pushMeter(); const n = count.n; const t = performance.now();
  const r = await repo.receive(body, [{ name: p.ref, expect: p.from ?? null, to: p.to }], meter);
  times.push(performance.now() - t); stmts.push(count.n - n); work.push((1024 * MIB - meter.left("bytes")) / MIB);

  if (!r.results[0]?.ok) refused++;

 if (p.ref === "refs/heads/main") mainTip = p.to;
}

const pushS = (performance.now() - began) / 1000; const tenth = Math.max(5, Math.floor(times.length / 10));

const cold = async () => { const r = new Repository(sql, opts); const n = count.n; const t = performance.now(); let got: Uint8Array | null = null; let error = "";

 try { got = await r.read("refs/heads/main", s.read); } catch (e) { error = String(e).slice(0, 80); }

 return { ms: +(performance.now() - t).toFixed(1), stmts: count.n - n, bytes: got?.length, error }; };

const reads = [await cold(), await cold(), await cold()];

const clone = async (to: string) => {
  const fresh = new Repository(sql, opts);

  const server = createServer((req, res) => void (async () => { const h = new Headers();

 for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) h.set(k, String(v));

 // SAFETY: Node takes duplex and its own web stream in a RequestInit.
 const init = (req.method === "POST" ? { method: "POST", headers: h, body: Readable.toWeb(req), duplex: "half" } : { headers: h }) as RequestInit;
 const { response } = await gitHttp(fresh, new Request(`http://localhost${req.url ?? "/"}`, init), { read: true, write: false }); res.writeHead(response.status, Object.fromEntries(response.headers));

 if (response.body) for await (const x of response.body) if (!res.write(x)) await new Promise((r) => res.once("drain", r)); res.end(); })().catch(() => res.destroy()));

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const n = count.n; const t = performance.now(); let ok = "ok";

  // SAFETY: the listener is on a TCP port, which returns an AddressInfo.
  const { port } = server.address() as AddressInfo;

  try { await run("git", ["clone", "-q", "--mirror", `http://127.0.0.1:${port}/r.git`, to]); } catch (e) { ok = String(e).slice(-90); }

  const ms = Math.round(performance.now() - t); const st = count.n - n; server.close();

  if (ok === "ok") { await run("git", ["-C", to, "fsck", "--full", "--no-dangling"]); const ids = async (g: string) => (await run("bash", ["-c", `git -C ${g} rev-list --objects --all | cut -c1-40 | sort | shasum`])).stdout;

 if ((await ids(to)) !== (await ids(git))) ok = "DIFFERENT OBJECTS"; }

  rmSync(to, { recursive: true, force: true });

 return { ms, stmts: st, ok };
};

const size = () => { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); const one = (q: string) => Number(Object.values(db.prepare(q).get() ?? { a: 0 })[0] ?? 0); const has = one("SELECT count(*) FROM sqlite_master WHERE name = 'whole_bases'");

 return { packs: +(one("SELECT coalesce(sum(bytes),0) FROM packs WHERE state='live'") / MIB).toFixed(1), whole: has ? +(one("SELECT coalesce(sum(length(z)),0) FROM whole_bases") / MIB).toFixed(2) : 0 }; };

const c1 = await clone(`${file}.c1`); const stored = size();
const g = performance.now(); const gn = count.n; const gone = await repo.gc(); const gcMs = Math.round(performance.now() - g); const gcStmts = count.n - gn;
const c2 = await clone(`${file}.c2`); const after = size(); const readAfter = await cold();

console.log(JSON.stringify({ kind, arm: process.env.ARM ?? "", pushes: times.length, refused, pushS: Math.round(pushS), pushMs: [avg(times.slice(1, 1 + tenth)), avg(times.slice(-tenth))], pushStmts: [avg(stmts.slice(1, 1 + tenth)), avg(stmts.slice(-tenth))], pushWorkMiB: [avg(work.slice(1, 1 + tenth)), avg(work.slice(-tenth))], coldRead: reads[1], cloneBefore: c1, gcMs, gcStmts, gc: gone, cloneAfter: c2, coldReadAfterGc: readAfter, storedMiB: stored, storedAfterGcMiB: after, rssMiB: Math.round(process.resourceUsage().maxRSS / 1024 / (process.platform === "darwin" ? 1024 : 1)) }));

db.close();

 for (const x of ["", "-wal", "-shm"]) if (existsSync(file + x)) rmSync(file + x);

writeFileSync(`${dir}/.done`, "");
