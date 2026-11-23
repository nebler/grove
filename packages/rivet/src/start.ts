import type { AddressInfo } from "node:net";
import { createClient } from "rivetkit/client";
import { listenFrontDoor } from "./front-door.js";
import { ConfigError, type Registry, createRegistry } from "./registry.js";

export { ConfigError };

const HEALTH_TIMEOUT_MS = 5000;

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

async function answering(endpoint: string): Promise<void> {
  const health = new URL("/health", endpoint);

  const res = await fetch(health, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }).catch((e: Error) => {
    throw new ConfigError(`no Rivet engine answers at ${health.origin}: ${e.message}`);
  });

  await res.body?.cancel();

  if (!res.ok) throw new ConfigError(`the Rivet engine at ${health.origin} is not healthy: ${res.status}`);
}

export async function startGrove(endpoint: string | undefined, port: number, host: string): Promise<Grove> {
  const registry = createRegistry(process.env.GROVE_REQUEST_MEMORY_MIB, endpoint);
  const config = registry.parseConfig();

  if (config.endpoint === undefined) throw new ConfigError("no Rivet engine to use: set RIVET_ENDPOINT, or run outside production for a local engine");

  const engine: Engine = { endpoint: config.endpoint, namespace: config.namespace, token: config.token ?? "default" };

  if (!config.engineSpawn) await answering(engine.endpoint);

  try {
    await registry.startAndWait();
  } catch (e) {
    await registry.shutdown();
    throw e;
  }

  const client = createClient<Registry>(engine);
  const actorId = async (ns: string, repo: string) => client.repo.get([ns, await client.namespace.get([ns]).repoId(repo)]).resolve();

  const stop = async () => {
    await client.dispose();
    await registry.shutdown();
  };

  try {
    const server = await listenFrontDoor({ url: new URL(engine.endpoint).origin, namespace: engine.namespace, token: engine.token }, actorId, port, host);
    // SAFETY: the front door listens on a TCP port, which returns an AddressInfo.
    const address = server.address() as AddressInfo;

    return {
      port: address.port,
      engine,
      close: async () => {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
        await stop();
      },
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
