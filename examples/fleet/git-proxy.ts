import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";

export interface Engine {
  endpoint: string;
  namespace: string;
  token: string;
}

export async function gitProxy(engine: Engine): Promise<{ url: string; close(): void }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [, actor = "", key = "", ...path] = url.pathname.split("/");
    const query = new URLSearchParams({ "rvt-namespace": engine.namespace, "rvt-method": "get", "rvt-key": key, "rvt-token": engine.token });
    const service = url.searchParams.get("service");

    if (service) query.set("service", service);

    req.pipe(request(`${engine.endpoint}/gateway/${actor}/request/${path.join("/")}?${query}`, { method: req.method ?? "GET", headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    }));
  }).listen(0, "127.0.0.1");

  await once(server, "listening");

  // SAFETY: a server listening on a TCP host and port has an AddressInfo address.
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
