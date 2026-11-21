// Starts grove's actors as a Rivet node and a small front door that gives each repo a plain
// git URL, http://host:8787/<namespace>/<repo>.git, and streams requests to its actor.
// With RIVET_ENDPOINT (http://<namespace>:<token>@host:6420) the node joins that control plane,
// such as a self-hosted rivetdev/engine; without it RivetKit starts a local engine for development.
import { writeSync } from "node:fs";
import { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse, createServer, request } from "node:http";
import { AddonLoadError } from "grove-store/errors";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";

// The registry loads the addon before either listener starts.
const { registry } = await import("./registry.js").catch((e) => {
  if (!(e instanceof AddonLoadError)) throw e;

  writeSync(process.stderr.fd, `${e.message}\n`);
  process.exit(1);
});

const endpoint = new URL(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");

// The namespace and token ride in the endpoint's user and password; the local engine's are "default".
const RIVET_NAMESPACE = decodeURIComponent(endpoint.username) || "default";
const ENGINE_TOKEN = decodeURIComponent(endpoint.password) || process.env.RIVET_TOKEN || "default";
const ENGINE = `${endpoint.protocol}//${endpoint.host}`;
const PORT = Number(process.env.GROVE_PORT ?? 8787);

// 0.0.0.0 when the container has its own network namespace and publishes this port.
const LISTEN = process.env.GROVE_LISTEN ?? "127.0.0.1";

// Git's three paths only: the rest of a repo actor's onRequest (a clone's bundle) stays behind Rivet's gateway.
const ROUTE = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*?)\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)(?:\?(.*))?$/;
const FORWARDED = ["content-type", "content-encoding", "git-protocol", "accept"];
const DROPPED = new Set(["content-length", "transfer-encoding", "connection"]);

type Client = ReturnType<typeof createClient<typeof registry>>;

function forwardedHeaders(req: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};

  for (const h of FORWARDED) {
    const v = req.headers[h];

    if (v !== undefined) headers[h] = v;
  }

  // Rivet's gateway reads Authorization as its own token, so git's credentials travel under another name.
  if (req.headers.authorization) headers["x-grove-authorization"] = req.headers.authorization;

  return headers;
}

// The namespace's ArtifactsError codes, as HTTP statuses; anything else is a 502 with a fixed body.
const STATUS = new Map([["INVALID_REPO_NAME", 400], ["INVALID_INPUT", 400], ["CREATE_IN_PROGRESS", 409], ["FORK_IN_PROGRESS", 409], ["IMPORT_IN_PROGRESS", 409]]);

function statusOf(e: Error): number {
  // RivetKit's own "not found" (an actor or namespace nobody made) has codes of its own.
  if (/not.found/i.test(RivetError.isRivetError(e) ? e.code : "") || /not.found/i.test(e.message)) return 404;

  return (RivetError.isRivetError(e) ? STATUS.get(e.code) : undefined) ?? 502;
}

function fail(res: ServerResponse, e: Error) {
  const status = statusOf(e);

  if (status === 502) console.error("front door: request failed", e);

  if (res.headersSent) res.destroy(e);
  else res.writeHead(status).end(`${status === 404 ? "repository not found" : status === 502 ? "upstream failed" : e.message}\n`);
}

/** Streams one git request to its repo's actor through Rivet's gateway, both ways. */
async function proxy(client: Client, req: IncomingMessage, res: ServerResponse) {
  const m = ROUTE.exec(req.url ?? "");

  if (!m) {
    res.writeHead(404).end("not found\n");

    return;
  }

  const [, ns = "", name = "", path = "", query = ""] = m;
  // A repo's actor is keyed by its incarnation, which only the namespace knows. `get`, not
  // getOrCreate: an anonymous request for a namespace nobody made answers 404 and makes nothing.
  const actor = await client.repo.get([ns, await client.namespace.get([ns]).repoId(name)]).resolve();
  // Only git's own parameter goes on: the gateway's (rvt-*) are ours to set.
  const service = new URLSearchParams(query).get("service");
  const params = new URLSearchParams({ "rvt-namespace": RIVET_NAMESPACE, "rvt-token": ENGINE_TOKEN });

  if (service !== null) params.set("service", service);

  const target = `${ENGINE}/gateway/${encodeURIComponent(actor)}/request${path}?${params}`;

  const upstream = request(target, { method: req.method ?? "GET", headers: forwardedHeaders(req) }, (up) => {
    const headers: OutgoingHttpHeaders = {};

    for (const [k, v] of Object.entries(up.headers)) {
      if (v !== undefined && !DROPPED.has(k)) headers[k] = v;
    }

    res.writeHead(up.statusCode ?? 502, headers);
    up.pipe(res);
  });

  upstream.on("error", (e) => fail(res, e));
  req.pipe(upstream);
}

registry.start();

const client = createClient<typeof registry>(process.env.RIVET_ENDPOINT ?? ENGINE);

createServer((req, res) => {
  proxy(client, req, res).catch((e: Error) => fail(res, e));
})
  .listen(PORT, LISTEN, () => console.log(`grove: git on http://${LISTEN}:${PORT}/<namespace>/<repo>.git`));
