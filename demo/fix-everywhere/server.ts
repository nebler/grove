import { once } from "node:events";
import { readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { createClient } from "rivetkit/client";
import { MOST_APPS, VISITOR_NOTES, appsOf } from "./apps.js";
import type { Landed, Replaced, Side, State, registry as Registry } from "./wall.js";

const SETTINGS = {
  RIVETKIT_STORAGE_PATH: join(import.meta.dirname, "data"),
  RIVET_RUN_ENGINE_PORT: "6520",
  RIVET_RUN_SERVICES: "0",
  RIVET_LOG_LEVEL: "error",
};

for (const [name, value] of Object.entries(SETTINGS)) process.env[name] ??= value;

const { registry } = await import("./wall.js");

function wholeNumber(name: string, fallback: number, most: number): number {
  const value = process.env[name] ?? String(fallback);

  if (!/^\d{1,9}$/.test(value) || Number(value) < 1 || Number(value) > most) {
    console.error(`${name} must be a whole number from 1 to ${most}, got ${JSON.stringify(value)}`);
    process.exit(1);
  }

  return Number(value);
}

const PORT = wholeNumber("DEMO_PORT", 8791, 65_535);
const COUNT = wholeNumber("APPS", 500, MOST_APPS);
const MOST_BODY = 1 << 20;
const ENGINE_START_MS = 30_000;
const apps = appsOf(COUNT);
const watching = new Set<ServerResponse>();

const { endpoint, namespace, token } = registry.parseConfig();

const late = setTimeout(() => {
  console.error(`fix-everywhere: Rivet's engine did not start in ${ENGINE_START_MS / 1000} s. Its log, in ${process.env.RIVETKIT_STORAGE_PATH}/.rivetkit/var/logs/rivet-engine, says why: a port in use (RIVET_RUN_ENGINE_PORT sets it) or under 4 GB free on that disk, for example.`);
  process.exit(1);
}, ENGINE_START_MS);

await registry.startAndWait();

clearTimeout(late);

const client = createClient<typeof Registry>({ endpoint: endpoint ?? "", namespace: namespace ?? "", token: token ?? "default" });
const wall = client.wall.getOrCreate(["main"]);
const live = wall.connect();

let states: State[] = [];
let bytes = 0;
let built = 0;
let running = false;
let last: (Omit<Replaced, "landed"> & { side: Side; count: number }) | null = null;

const own = () => states.flatMap((state, i) => (state === "own" ? [i] : []));
const view = () => ({ apps, states, bytes, built, running, last, own: own() });

function tell(event: string, data: string) {
  for (const res of watching) res.write(`event: ${event}\ndata: ${data}\n\n`);
}

live.on("built", (n: number) => {
  built = n;
  tell("built", String(n));
});

live.on("landed", ({ index }: Landed) => tell("landed", String(index)));

async function replace(side: Side): Promise<void> {
  running = true;
  tell("started", JSON.stringify(side));

  try {
    const { landed, ...rest } = await live.replace(side, COUNT);

    for (const { index } of landed) states[index] = side === "fix" ? "fixed" : "open";

    last = { ...rest, side, count: landed.length };
    bytes = await live.size();
  } finally {
    running = false;
    tell("done", JSON.stringify(view()));
  }
}

function send(res: ServerResponse, type: string, body: string) {
  res.writeHead(200, { "content-type": type, "cache-control": "no-store", "access-control-allow-origin": "*" }).end(body);
}

function json(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
}

const refuse = (res: ServerResponse, status: number, error: string) => json(res, status, JSON.stringify({ error }));

const fromThisPage = (req: IncomingMessage) => req.headers.origin === undefined || req.headers.origin === `http://${req.headers.host}`;

async function pass(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (Number(req.headers["content-length"] ?? 0) > MOST_BODY) return refuse(res, 413, "the request is too large");

  const headers = new Headers();

  for (const name of ["accept", "content-type", "content-encoding", "git-protocol"]) {
    const value = req.headers[name];

    if (value !== undefined) headers.set(name, String(value));
  }

  const method = req.method ?? "GET";
  const answer = await wall.fetch(`${url.pathname}${url.search}`, method === "POST" ? { method, headers, body: await buffer(req) } : { method, headers });

  res.writeHead(answer.status, Object.fromEntries(answer.headers));

  if (!answer.body) {
    res.end();

    return;
  }

  // SAFETY: Node's fetch answers with a body of its own web stream class.
  await pipeline(Readable.fromWeb(answer.body as ReadableStream), res);
}

function watch(res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  watching.add(res);
  res.on("close", () => watching.delete(res));
  res.write(`event: view\ndata: ${JSON.stringify(view())}\n\n`);
}

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (/^\/(app|git)\/[^/]+(\/|$)/.test(url.pathname)) return pass(req, res, url);

  if (url.pathname === "/") return send(res, "text/html; charset=utf-8", readFileSync(join(import.meta.dirname, "page.html"), "utf8"));

  if (url.pathname === "/notes.json") return send(res, "application/json", JSON.stringify(VISITOR_NOTES));

  if (url.pathname === "/api/watch") return watch(res);

  if (url.pathname === "/api/history") {
    const index = apps.findIndex(({ name }) => name === url.searchParams.get("app"));

    return index < 0 ? refuse(res, 404, "no such app") : json(res, 200, JSON.stringify(await wall.history(index)));
  }

  const side = /^\/api\/(fix|reopen)$/.exec(url.pathname)?.[1];

  if (side !== "fix" && side !== "reopen") return refuse(res, 404, "not found");

  if (req.method !== "POST" || !fromThisPage(req)) return refuse(res, 403, "only the demo's own page may do that");

  if (running || states.length < COUNT) return refuse(res, 409, "the wall is busy");

  await replace(side);

  return json(res, 200, JSON.stringify(last));
}

const server = createServer((req, res) => {
  answer(req, res).catch((e: Error) => {
    console.error(`fix-everywhere: ${req.method} ${req.url}: ${e.message}`);

    if (res.headersSent) res.destroy();
    else refuse(res, 500, e.message);
  });
});

let stopping: Promise<void> | null = null;

function stop(): Promise<void> {
  stopping ??= (async () => {
    server.closeAllConnections();
    server.close();
    await client.dispose();
    await registry.shutdown();
    process.exit(0);
  })();

  return stopping;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop());

server.listen(PORT, "127.0.0.1");

await once(server, "listening");

console.log(`fix-everywhere: open http://127.0.0.1:${PORT}`);

const start = performance.now();

await live.build(COUNT);

states = await live.states(COUNT);

bytes = await live.size();

tell("done", JSON.stringify(view()));

console.log(`fix-everywhere: ${COUNT} apps are ready after ${((performance.now() - start) / 1000).toFixed(1)} s, ${Math.round(bytes / COUNT / 1024)} KB each`);
