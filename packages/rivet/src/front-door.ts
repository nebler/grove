import { type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse, createServer } from "node:http";
import type { ArtifactsErrorCode } from "grove-artifacts";
import { RivetError } from "rivetkit";
import { proxyHttp } from "./proxy.js";

export interface Gateway {
  url: string;
  namespace: string;
  token: string;
}

export type RepoActorId = (namespace: string, repo: string) => Promise<string>;

const GIT_HTTP_ROUTE = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*?)\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)(?:\?(.*))?$/;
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

  if (req.headers.authorization) headers["x-grove-authorization"] = req.headers.authorization;

  return headers;
}

function httpStatusForError(e: Error): number {
  if (/not.found/i.test(RivetError.isRivetError(e) ? e.code : "") || /not.found/i.test(e.message)) return 404;

  return RivetError.isRivetError(e) && isArtifactsCode(e.code) ? ARTIFACTS_HTTP_STATUS[e.code] : 502;
}

function sendErrorResponse(res: ServerResponse, e: Error) {
  const status = httpStatusForError(e);

  if (status === 502) console.error("front door: request failed", e);

  if (res.headersSent) res.destroy(e);
  else res.writeHead(status).end(`${status === 404 ? "repository not found" : status === 502 ? "upstream failed" : e.message}\n`);
}

async function routeGitRequest(gateway: Gateway, actorId: RepoActorId, req: IncomingMessage, res: ServerResponse) {
  const match = GIT_HTTP_ROUTE.exec(req.url ?? "");

  if (!match) {
    res.writeHead(404).end("not found\n");

    return;
  }

  const [, ns = "", name = "", path = "", query = ""] = match;
  const id = await actorId(ns, name);
  const service = new URLSearchParams(query).get("service");
  const gatewayParams = new URLSearchParams({ "rvt-namespace": gateway.namespace, "rvt-token": gateway.token });

  if (service !== null) gatewayParams.set("service", service);

  const target = `${gateway.url}/gateway/${encodeURIComponent(id)}/request${path}?${gatewayParams}`;

  proxyHttp(req, res, target, forwardedHeaders(req), (error) => sendErrorResponse(res, error));
}

export function listenFrontDoor(gateway: Gateway, actorId: RepoActorId, port: number, host: string): Promise<Server> {
  const server = createServer((req, res) => {
    routeGitRequest(gateway, actorId, req, res).catch((e: Error) => sendErrorResponse(res, e));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
