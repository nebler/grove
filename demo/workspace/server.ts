import { readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { join } from "node:path";
import { DemoError, Session } from "./session.js";

await import("../../packages/rivet/src/server.js");

const PORT = Number(process.env.DEMO_PORT ?? 8790);
const STEP_MS = Number(process.env.STEP_MS ?? 2500);
const PAGE = readFileSync(join(import.meta.dirname, "page.html"));

const session = new Session(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420", STEP_MS);

await session.start();

async function answer(req: IncomingMessage, url: URL) {
  const q = (name: string) => url.searchParams.get(name) ?? "";

  switch (`${req.method} ${url.pathname}`) {
    case "GET /api/state": return session.state();
    case "GET /api/commit": return session.commit(q("repo"), q("oid"));
    case "POST /api/continue": return { saved: await session.continueFrom(q("oid")) };
    case "POST /api/fork": return session.fork().then(() => session.state());
    case "POST /api/keep": return session.keep(q("name")).then(() => session.state());
    default: return undefined;
  }
}

function send(res: ServerResponse, status: number, json: string) {
  res.writeHead(status, { "content-type": "application/json" }).end(json);
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);

    return;
  }

  answer(req, url).then(
    (body) => (body === undefined ? send(res, 404, JSON.stringify({ error: "not found" })) : send(res, 200, JSON.stringify(body))),
    (e: Error) => send(res, e instanceof DemoError ? 409 : 500, JSON.stringify({ error: e.message })),
  );
}).listen(PORT, "127.0.0.1", () => console.log(`workspace demo: open http://127.0.0.1:${PORT}`));
