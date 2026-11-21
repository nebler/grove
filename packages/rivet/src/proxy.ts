// Streams HTTP between the front door and Rivet's gateway.
import { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse, request } from "node:http";
import { pipeline } from "node:stream";

const HOP_BY_HOP_RESPONSE_HEADERS = new Set(["content-length", "transfer-encoding", "connection"]);

/** Opens the gateway request, using the front door's error response if the gateway fails. */
export function proxyHttp(req: IncomingMessage, res: ServerResponse, target: string, headers: OutgoingHttpHeaders, onError: (error: Error) => void) {
  if (res.destroyed) return;

  const upstream = request(target, { method: req.method ?? "GET", headers: headers }, (up) => {
    const responseHeaders: OutgoingHttpHeaders = {};

    for (const [key, value] of Object.entries(up.headers)) {
      if (value !== undefined && !HOP_BY_HOP_RESPONSE_HEADERS.has(key)) responseHeaders[key] = value;
    }

    res.writeHead(up.statusCode ?? 502, responseHeaders);
    pipeline(up, res, () => {});
  });

  // A closed downstream socket cannot receive the rest of the gateway's response.
  res.once("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.once("aborted", () => upstream.destroy());
  req.once("error", () => upstream.destroy());
  upstream.on("error", (e) => {
    if (!res.destroyed) onError(e);
  });
  req.pipe(upstream);
}
