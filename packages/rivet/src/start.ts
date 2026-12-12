import type { AddressInfo } from "node:net";
import { availableParallelism } from "node:os";
import { createClient } from "rivetkit/client";
import { listenFrontDoor } from "./front-door.js";
import { KEPT_LINKS, LINK_ANSWER_MS, LINK_IDLE_MS, type NamespaceLink, keptRoutes, linkState } from "./kept-routes.js";
import { ConfigError, testLimitsLine } from "./limits.js";
import { type Registry, createRegistry, createWorkspaceRegistry } from "./registry.js";

export { ConfigError, testLimitsLine };

const ENGINE_BLOCK_CACHE_KEY = "RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES";
const ENGINE_BLOCK_CACHE_BYTES = 32 << 20;

export function engineCaps(env: NodeJS.ProcessEnv, platform = process.platform, cpus = availableParallelism()) {
  const caps: Partial<Record<typeof ENGINE_BLOCK_CACHE_KEY | "_RJEM_MALLOC_CONF", string>> = {};

  if (env.GROVE_ENGINE_DEFAULTS === "1") return caps;

  if (env[ENGINE_BLOCK_CACHE_KEY] === undefined) caps[ENGINE_BLOCK_CACHE_KEY] = String(ENGINE_BLOCK_CACHE_BYTES);

  const twoArenas = cpus <= 4 || env.GROVE_LOW_MEMORY === "engine";

  if (platform === "linux" && twoArenas && env._RJEM_MALLOC_CONF === undefined) {
    caps._RJEM_MALLOC_CONF = "dirty_decay_ms:500,muzzy_decay_ms:0,narenas:2";
  }

  return caps;
}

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

export function startGrove(endpoint: string | undefined, port: number, host: string): Promise<Grove> {
  return start(endpoint, port, host, "full");
}

export function startWorkspaces(endpoint: string | undefined, port: number, host: string): Promise<Grove> {
  return start(endpoint, port, host, "workspaces");
}

async function start(endpoint: string | undefined, port: number, host: string, mode: "full" | "workspaces"): Promise<Grove> {
  if (!endpoint && !process.env.RIVET_ENDPOINT) Object.assign(process.env, engineCaps(process.env));

  const registry = mode === "full" ? createRegistry(process.env.GROVE_REQUEST_MEMORY_MIB, endpoint) : createWorkspaceRegistry(endpoint);
  const config = registry.parseConfig();

  if (config.endpoint === undefined) throw new ConfigError("no Rivet engine to use: set RIVET_ENDPOINT, or run outside production for a local engine");

  const engine: Engine = { endpoint: config.endpoint, namespace: config.namespace, token: config.token ?? "default" };

  try {
    await registry.startAndWait();
  } catch (e) {
    await registry.shutdown();
    throw e;
  }

  const routes = mode === "full" ? repositoryRoutes(engine) : null;

  const stop = async () => {
    try {
      await routes?.close();
    } finally {
      await registry.shutdown();
    }
  };

  try {
    const server = await listenFrontDoor({ url: new URL(engine.endpoint).origin, namespace: engine.namespace, token: engine.token }, routes?.route ?? null, port, host);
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

function repositoryRoutes(engine: Engine) {
  let client: ReturnType<typeof createClient<Registry>> | null = null;

  const namespaceHandle = (ns: string) => {
    client ??= createClient<Registry>(engine);

    return client.namespace.get([ns]);
  };

  const openLink = (ns: string): NamespaceLink => {
    const conn = namespaceHandle(ns).connect();

    return {
      state: () => linkState(conn.connStatus),
      gitRoute: (repo, token) => conn.gitRoute(repo, token),
      dispose: () => conn.dispose(),
    };
  };

  const routes = keptRoutes((ns, repo, token) => namespaceHandle(ns).gitRoute(repo, token), openLink, KEPT_LINKS, LINK_IDLE_MS, LINK_ANSWER_MS);

  return {
    route: routes.route,
    close: async () => {
      await routes.close();
      await client?.dispose();
    },
  };
}
