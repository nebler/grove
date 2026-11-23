import type { AddressInfo } from "node:net";
import { createClient } from "rivetkit/client";
import { gatewayOf, listenFrontDoor } from "./front-door.js";
import { ConfigError, type Registry, createRegistry } from "./registry.js";

export { ConfigError };

export interface Grove {
  port: number;
  close(): Promise<void>;
}

export async function startGrove(endpoint: string, port: number, host: string): Promise<Grove> {
  const registry = createRegistry();

  await registry.startAndWait();

  const client = createClient<Registry>(endpoint);
  const actorId = async (ns: string, repo: string) => client.repo.get([ns, await client.namespace.get([ns]).repoId(repo)]).resolve();

  try {
    const server = await listenFrontDoor(gatewayOf(new URL(endpoint)), actorId, port, host);
    // SAFETY: the front door listens on a TCP port, which returns an AddressInfo.
    const address = server.address() as AddressInfo;

    return {
      port: address.port,
      close: async () => {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
        await client.dispose();
        await registry.shutdown();
      },
    };
  } catch (e) {
    await client.dispose();
    await registry.shutdown();
    throw e;
  }
}
