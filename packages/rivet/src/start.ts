import type { AddressInfo } from "node:net";
import { createClient } from "rivetkit/client";
import { listenFrontDoor } from "./front-door.js";
import { ConfigError, type Registry, createRegistry, limitsFrom, testLimitsLine } from "./registry.js";

export { ConfigError, testLimitsLine };

export interface Engine {
  endpoint: string;
  namespace: string;
  token: string;
}

export interface Grove {
  port: number;
  engine: Engine;
  close(): Promise<void>;
}

export async function startGrove(endpoint: string | undefined, port: number, host: string): Promise<Grove> {
  const limits = limitsFrom(process.env);
  const registry = createRegistry(process.env.GROVE_REQUEST_MEMORY_MIB, endpoint, limits);
  const config = registry.parseConfig();

  if (config.endpoint === undefined) throw new ConfigError("no Rivet engine to use: set RIVET_ENDPOINT, or run outside production for a local engine");

  const engine: Engine = { endpoint: config.endpoint, namespace: config.namespace, token: config.token ?? "default" };

  try {
    await registry.startAndWait();
  } catch (e) {
    await registry.shutdown();
    throw e;
  }

  let client: ReturnType<typeof createClient<Registry>> | null = null;

  const actorId = async (ns: string, repo: string) => {
    client ??= createClient<Registry>(engine);

    return client.repo.get([ns, await client.namespace.get([ns]).repoId(repo)]).resolve();
  };

  const stop = async () => {
    await client?.dispose();
    await registry.shutdown();
  };

  try {
    const server = await listenFrontDoor({ url: new URL(engine.endpoint).origin, namespace: engine.namespace, token: engine.token }, actorId, port, host);
    // SAFETY: the front door listens on a TCP port, which returns an AddressInfo.
    const address = server.address() as AddressInfo;
    let closing: Promise<void> | null = null;

    return {
      port: address.port,
      engine,
      close: () => {
        closing ??= (async () => {
          server.closeAllConnections();
          await new Promise((done) => server.close(done));
          await stop();
        })();

        return closing;
      },
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
