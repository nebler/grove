import { type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse, createServer } from "node:http";
import type { ArtifactsErrorCode } from "grove-artifacts";
import { uploadPackV2Advertisement } from "grove-git";
import { RivetError } from "rivetkit";
import { isActorNotFound } from "./errors.js";
import { proxyHttp } from "./proxy.js";

interface Gateway {
  url: string;
  namespace: string;
  token: string;
}

export interface RepoRoute {
  id: string;
  access: "read" | "write" | null;
}

export type RouteRepo = (namespace: string, repo: string, token: string | null) => Promise<RepoRoute>;

const GIT_HTTP_ROUTE = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*?)\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)(?:\?(.*))?$/;
const WORKSPACE_GIT_ROUTE = /^\/_workspace\/([^/?]+?)\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)(?:\?(.*))?$/;
const FORWARDED_REQUEST_HEADERS = ["content-type", "content-encoding", "git-protocol", "accept"];

const ARTIFACTS_HTTP_STATUS: Record<ArtifactsErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_REPO_NAME: 400,
  INVALID_TTL: 502,
  INVALID_URL: 502,
  REMOTE_AUTH_REQUIRED: 502,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 502,
  CREATE_IN_PROGRESS: 409,
  IMPORT_IN_PROGRESS: 409,
  FORK_IN_PROGRESS: 409,
  INTERNAL_ERROR: 502,
  UPSTREAM_UNAVAILABLE: 502,
  MEMORY_LIMIT: 502,
};

const isArtifactsCode = (code: string): code is ArtifactsErrorCode => Object.hasOwn(ARTIFACTS_HTTP_STATUS, code);

function forwardedHeaders(req: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};

  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers[name];

    if (value !== undefined) headers[name] = value;
  }

  return headers;
}

function bearerOrBasicToken(header: string): string | null {
  if (header.startsWith("Bearer ")) return header.slice(7);

  if (!header.startsWith("Basic ")) return null;

  const decoded = Buffer.from(header.slice(6), "base64").toString();

  return decoded.slice(decoded.indexOf(":") + 1);
}

const actorKeyPart = (part: string) => part.replace(/\\/g, "\\\\").replace(/,/g, "\\,");

function httpStatusForError(e: Error): number {
  if (isActorNotFound(e)) return 404;

  return RivetError.isRivetError(e) && e.group === "user" && isArtifactsCode(e.code) ? ARTIFACTS_HTTP_STATUS[e.code] : 502;
}

export const isNamespaceAnswer = (e: Error) => httpStatusForError(e) !== 502;

function sendErrorResponse(res: ServerResponse, e: Error) {
  const status = httpStatusForError(e);

  if (status === 502) console.error("front door: request failed", e);

  if (res.headersSent) res.destroy(e);
  else res.writeHead(status).end(`${status === 404 ? "repository not found" : status === 502 ? "upstream failed" : e.message}\n`);
}

function decodedName(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

interface ActorRequest {
  actor: "repo" | "workspace";
  key: string;
  path: string;
  service: string | null;
}

function proxyToActor(gateway: Gateway, to: ActorRequest, added: OutgoingHttpHeaders, req: IncomingMessage, res: ServerResponse) {
  const gatewayParams = new URLSearchParams({ "rvt-namespace": gateway.namespace, "rvt-method": "get", "rvt-key": to.key, "rvt-token": gateway.token });

  if (to.service !== null) gatewayParams.set("service", to.service);

  proxyHttp(req, res, `${gateway.url}/gateway/${to.actor}/request${to.path}?${gatewayParams}`, { ...forwardedHeaders(req), ...added }, (error) => sendErrorResponse(res, error));
}

function routeWorkspaceGitRequest(gateway: Gateway, match: RegExpExecArray, req: IncomingMessage, res: ServerResponse) {
  const [, part = "", path = "", query = ""] = match;
  const name = decodedName(part);
  const service = new URLSearchParams(query).get("service");

  if (name === null) {
    res.writeHead(404).end("not found\n");

    return;
  }

  if (path === "/git-receive-pack" || (path === "/info/refs" && service !== "git-upload-pack")) {
    res.writeHead(403).end("a workspace's git URL is read-only\n");

    return;
  }

  const token = bearerOrBasicToken(req.headers.authorization ?? "");

  proxyToActor(gateway, { actor: "workspace", key: actorKeyPart(name), path, service }, token ? { "x-grove-token": token } : {}, req, res);
}

async function routeGitRequest(gateway: Gateway, routeRepo: RouteRepo | null, req: IncomingMessage, res: ServerResponse) {
  const workspace = WORKSPACE_GIT_ROUTE.exec(req.url ?? "");

  if (workspace) {
    routeWorkspaceGitRequest(gateway, workspace, req, res);

    return;
  }

  const match = GIT_HTTP_ROUTE.exec(req.url ?? "");

  if (!match || routeRepo === null) {
    res.writeHead(404).end("not found\n");

    return;
  }

  const [, ns = "", name = "", path = "", query = ""] = match;
  const { id, access } = await routeRepo(ns, name, bearerOrBasicToken(req.headers.authorization ?? "") || null);
  const service = new URLSearchParams(query).get("service");

  const asksCapabilities = access !== null && req.method === "GET" && path === "/info/refs" && service === "git-upload-pack";
  const capabilities = asksCapabilities ? uploadPackV2Advertisement(String(req.headers["git-protocol"] ?? "")) : null;

  if (capabilities !== null) {
    res.writeHead(200, capabilities.headers).end(capabilities.body);

    return;
  }

  proxyToActor(gateway, { actor: "repo", key: `${actorKeyPart(ns)},${actorKeyPart(id)}`, path, service }, access !== null ? { "x-grove-access": access } : {}, req, res);
}

export function listenFrontDoor(gateway: Gateway, routeRepo: RouteRepo | null, port: number, host: string): Promise<Server> {
  const server = createServer((req, res) => {
    routeGitRequest(gateway, routeRepo, req, res).catch((e: Error) => sendErrorResponse(res, e));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
