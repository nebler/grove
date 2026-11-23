import { readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { startGrove } from "grove-rivet/start";
import { type Action, DemoError, Session } from "./session.js";

class BadRequest extends Error {}

const ENDPOINT = process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420";
const PORT = Number(process.env.DEMO_PORT ?? 8790);
const STEP_MS = Number(process.env.STEP_MS ?? 2500);
const PAGE = readFileSync(join(import.meta.dirname, "page.html"));

const grove = await startGrove(ENDPOINT, 8787, "127.0.0.1");
const session = new Session(ENDPOINT, STEP_MS);

await session.start();

function act(url: URL, action: Action) {
  const version = url.searchParams.get("version") ?? "";

  if (!/^\d+$/.test(version)) throw new BadRequest("an action names the session version it was sent against: ?version=<n>");

  return session.act(action, Number(version));
}

async function answer(req: IncomingMessage, url: URL) {
  const q = (name: string) => url.searchParams.get(name) ?? "";

  switch (`${req.method} ${url.pathname}`) {
    case "GET /api/state": return session.state();
    case "GET /api/commit": return session.commit(q("repo"), q("oid"));
    case "POST /api/continue": return act(url, { kind: "continue", repo: q("repo"), oid: q("oid") });
    case "POST /api/fork": return act(url, { kind: "fork" });
    case "POST /api/keep": return act(url, { kind: "keep", name: q("name") });
    default: return undefined;
  }
}

function send(res: ServerResponse, status: number, json: string) {
  res.writeHead(status, { "content-type": "application/json" }).end(json);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);

    return;
  }

  answer(req, url).then(
    (body) => (body === undefined ? send(res, 404, JSON.stringify({ error: "not found" })) : send(res, 200, JSON.stringify(body))),
    (e: Error) => send(res, e instanceof BadRequest ? 400 : e instanceof DemoError ? 409 : 500, JSON.stringify({ error: e.message })),
  );
});

async function stop() {
  server.closeAllConnections();
  server.close();
  await session.close();
  await grove.close();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop());

server.listen(PORT, "127.0.0.1", () => console.log(`workspace demo: open http://127.0.0.1:${PORT}`));
