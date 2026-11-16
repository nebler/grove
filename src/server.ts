// Starts Rivet (with its local engine) and a small front door that gives each repo a plain
// git URL, http://host:8787/<namespace>/<repo>.git, and streams requests to its actor.
// In production this front door is a Worker (OpenOrange) or any HTTP router.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { namespace } from "./namespace.ts";
import { repo } from "./repo.ts";

export const registry = setup({ use: { repo, namespace } });

const ENGINE = process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420";
// The local engine's token; a real deployment passes its own.
const ENGINE_TOKEN = process.env.RIVET_TOKEN ?? "default";
const PORT = Number(process.env.GROVE_PORT ?? 8787);

if (process.argv[1]?.endsWith("server.ts")) {
  registry.start();
  const client = createClient<typeof registry>(ENGINE);

  createServer(async (req, res) => {
    const m = /^\/([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*?)\.git(\/[^?]*)(\?.*)?$/.exec(req.url ?? "");
    if (!m) { res.writeHead(404).end("not found\n"); return; }
    const [, ns, name, path, query] = m;
    try {
      const id = await client.repo.get([ns, name]).resolve();
      const sep = query ? "&" : "?";
      const target = `${ENGINE}/gateway/${encodeURIComponent(id)}/request${path}${query ?? ""}${sep}rvt-namespace=default&rvt-token=${encodeURIComponent(ENGINE_TOKEN)}`;
      const headers = new Headers();
      for (const h of ["content-type", "content-encoding", "git-protocol", "accept"]) {
        const v = req.headers[h];
        if (typeof v === "string") headers.set(h, v);
      }
      // Rivet's gateway reads Authorization as its own token, so git's credentials travel under another name.
      if (req.headers.authorization) headers.set("x-grove-authorization", req.headers.authorization);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        duplex: "half",
      } as RequestInit);
      const out: Record<string, string> = {};
      upstream.headers.forEach((v, k) => { if (!["content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v; });
      res.writeHead(upstream.status, out);
      if (upstream.body) Readable.fromWeb(upstream.body as any).pipe(res);
      else res.end();
    } catch (e: any) {
      const notFound = e?.code === "not_found" || /not.found/i.test(String(e?.message));
      res.writeHead(notFound ? 404 : 502).end(`${notFound ? "repository not found" : String(e?.message ?? e)}\n`);
    }
  }).listen(PORT, "127.0.0.1", () => console.log(`grove: git on http://127.0.0.1:${PORT}/<namespace>/<repo>.git`));
}
