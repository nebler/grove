import { writeSync } from "node:fs";
import { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse, createServer } from "node:http";
import { AddonLoadError } from "grove-store/errors";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import { proxyHttp } from "./proxy.js";
import type { Registry } from "./registry.js";

const { ConfigError, createRegistry, limitsFrom, testLimitsLine } = await import("./registry.js").catch((e) => {
  if (!(e instanceof AddonLoadError)) throw e;

  writeSync(process.stderr.fd, `${e.message}\n`);
  process.exit(1);
});

let registry: Registry;

try {
  const limits = limitsFrom(process.env);

  registry = createRegistry(process.env.GROVE_REQUEST_MEMORY_MIB, limits);

  const line = testLimitsLine(process.env);

  if (line) console.log(line);
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;

  writeSync(process.stderr.fd, `${e.message}\n`);
  process.exit(1);
}

const endpoint = new URL(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");

const RIVET_NAMESPACE = decodeURIComponent(endpoint.username) || "default";
const ENGINE_TOKEN = decodeURIComponent(endpoint.password) || process.env.RIVET_TOKEN || "default";
const ENGINE = `${endpoint.protocol}//${endpoint.host}`;
const PORT = Number(process.env.GROVE_PORT ?? 8787);

const LISTEN = process.env.GROVE_LISTEN ?? "127.0.0.1";

const GIT_HTTP_ROUTE = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*?)\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)(?:\?(.*))?$/;
const FORWARDED_REQUEST_HEADERS = ["content-type", "content-encoding", "git-protocol", "accept"];

type Client = ReturnType<typeof createClient<Registry>>;

function forwardedHeaders(req: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};

  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers[name];

    if (value !== undefined) headers[name] = value;
  }

  if (req.headers.authorization) headers["x-grove-authorization"] = req.headers.authorization;

  return headers;
}

const ARTIFACTS_HTTP_STATUS = new Map([["INVALID_REPO_NAME", 400], ["INVALID_INPUT", 400], ["CREATE_IN_PROGRESS", 409], ["FORK_IN_PROGRESS", 409], ["IMPORT_IN_PROGRESS", 409]]);

function httpStatusForError(e: Error): number {
  if (/not.found/i.test(RivetError.isRivetError(e) ? e.code : "") || /not.found/i.test(e.message)) return 404;

  return (RivetError.isRivetError(e) ? ARTIFACTS_HTTP_STATUS.get(e.code) : undefined) ?? 502;
}

function sendErrorResponse(res: ServerResponse, e: Error) {
  const status = httpStatusForError(e);

  if (status === 502) console.error("front door: request failed", e);

  if (res.headersSent) res.destroy(e);
  else res.writeHead(status).end(`${status === 404 ? "repository not found" : status === 502 ? "upstream failed" : e.message}\n`);
}

async function routeGitRequest(client: Client, req: IncomingMessage, res: ServerResponse) {
  const match = GIT_HTTP_ROUTE.exec(req.url ?? "");

  if (!match) {
    res.writeHead(404).end("not found\n");

    return;
  }

  const [, ns = "", name = "", path = "", query = ""] = match;
  const actorId = await client.repo.get([ns, await client.namespace.get([ns]).repoId(name)]).resolve();
  const service = new URLSearchParams(query).get("service");
  const gatewayParams = new URLSearchParams({ "rvt-namespace": RIVET_NAMESPACE, "rvt-token": ENGINE_TOKEN });

  if (service !== null) gatewayParams.set("service", service);

  const target = `${ENGINE}/gateway/${encodeURIComponent(actorId)}/request${path}?${gatewayParams}`;

  proxyHttp(req, res, target, forwardedHeaders(req), (error) => sendErrorResponse(res, error));
}

registry.start();

const client = createClient<Registry>(process.env.RIVET_ENDPOINT ?? ENGINE);

createServer((req, res) => {
  routeGitRequest(client, req, res).catch((e: Error) => sendErrorResponse(res, e));
})
  .listen(PORT, LISTEN, () => console.log(`grove: git on http://${LISTEN}:${PORT}/<namespace>/<repo>.git`));
