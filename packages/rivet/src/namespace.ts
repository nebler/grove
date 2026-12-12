import {
  type CreateOpts, type ForkOpts, type ForkPolicy, type ListOpts, Namespace, type RepoHost, checkName, checkScope, checkText, checkTtl,
  createOpts, createRepo, createResult, deleteRepo, finishDeletes, forkOpts, forkRepo, listOpts, listResult, repoInfo,
} from "grove-artifacts";
import { BusyError, ERROR_TEXT_LIMIT, LimitError, type Sql } from "grove-store";
import { RivetError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { action } from "./artifacts-errors.js";
import { isActorNotFound } from "./errors.js";
import { actorLog } from "./log.js";
import type { RepoRoute } from "./front-door.js";
import { forkActor, retryingOverload } from "./overload.js";
import type { Registry } from "./registry.js";
import type { RepoInput } from "./repo.js";

const PUBLIC_URL = process.env.GROVE_PUBLIC_URL ?? "http://127.0.0.1:8787";
const NAMESPACE_ACTION_TIMEOUT_MS = 10 * 60_000;

interface NamespaceVars {
  ns: Namespace | null;
}

function namespaceOf(c: { db: Sql; vars: NamespaceVars }): Namespace {
  c.vars.ns ??= new Namespace(c.db);

  return c.vars.ns;
}

interface RepoActors {
  get(key: string[]): RepoHandle;
  getOrCreate(key: string[], opts: { createWithInput: RepoInput }): RepoHandle;
  fork(actorId: string, opts: { key: string[] }): Promise<object>;
}

interface RepoHandle {
  resolve(): Promise<string>;
  seal(policy: ForkPolicy): Promise<void>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  info(): Promise<object>;
  destroy(): Promise<boolean>;
}

class RetryableCloneError extends Error {}

export async function sealRepo(handle: Pick<RepoHandle, "seal">, policy: ForkPolicy): Promise<void> {
  try {
    await retryingOverload(() => handle.seal(policy));
  } catch (e) {
    if (RivetError.isRivetError(e) && e.code === "UPSTREAM_UNAVAILABLE") throw new BusyError(e.message);

    throw e;
  }
}

export function rivetHost(repos: RepoActors, ns: string): RepoHost {
  return {
    init: async (id, opts) => {
      await repos.getOrCreate([ns, id], { createWithInput: opts }).resolve();
    },
    fork: async (from, to, policy) => {
      const source = await repos.get([ns, from]).resolve();

      if (await forkActor(() => repos.fork(source, { key: [ns, to] })) === "too-deep") return "too-deep";

      await sealRepo(repos.get([ns, to]), policy);

      return "forked";
    },
    clone: async (from, to, policy) => {
      const child = repos.get([ns, to]);

      const res = await child.fetch(`/clone?from=${encodeURIComponent(from)}`, { method: "POST" }).catch((e: Error) => {
        throw new RetryableCloneError(`clone of ${from}: ${e.message.slice(0, ERROR_TEXT_LIMIT)}`);
      });

      if (res.status === 413) throw new LimitError(await res.text());

      if (res.status === 503) throw new BusyError((await res.text()).slice(0, ERROR_TEXT_LIMIT) || "server busy, try again");

      if (!res.ok) throw new RetryableCloneError(`clone of ${from}: ${res.status} ${(await res.text()).slice(0, ERROR_TEXT_LIMIT)}`);

      await sealRepo(child, policy);
    },
    destroy: async (id) => {
      try {
        await repos.get([ns, id]).destroy();
      } catch (e) {
        if (!(e instanceof Error && isActorNotFound(e))) throw e;
      }
    },
  };
}

const repoRemoteUrl = (c: { key: string[] }, name: string) => `${PUBLIC_URL}/${c.key[0] ?? ""}/${name}.git`;

export const namespace = actor({
  options: { actionTimeout: NAMESPACE_ACTION_TIMEOUT_MS },
  createVars: (): NamespaceVars => ({ ns: null }),
  db: db({ onMigrate: (d) => new Namespace(d).migrate() }),
  onWake: async (c) => {
    await namespaceOf(c).abandonMakes();

    for (const e of await finishDeletes(namespaceOf(c), rivetHost(c.client<Registry>().repo, c.key[0] ?? ""))) {
      actorLog(c.key).warn("a delete a crash interrupted failed again", { error: e.message });
    }
  },
  actions: {
    create: (c, name: string, opts?: CreateOpts) => action(async () => {
      const { repo, token } = await createRepo(namespaceOf(c), rivetHost(c.client<Registry>().repo, c.key[0] ?? ""), checkName(name), createOpts(opts));

      return createResult(repo, token, repoRemoteUrl(c, repo.name));
    }),
    get: (c, name: string) => action(async () => {
      const row = await namespaceOf(c).get(checkName(name));

      return repoInfo(row, repoRemoteUrl(c, row.name));
    }),
    info: (c, name: string, id: string) => action(async () => {
      const row = await namespaceOf(c).get(checkName(name), checkText(id, "id"));

      return repoInfo(row, repoRemoteUrl(c, row.name));
    }),
    list: (c, opts?: ListOpts) => action(async () => listResult(await namespaceOf(c).list(listOpts(opts)))),
    repoId: (c, name: string) => action(async () => (await namespaceOf(c).get(checkName(name))).id),
    delete: (c, name: string) => action(() => deleteRepo(namespaceOf(c), rivetHost(c.client<Registry>().repo, c.key[0] ?? ""), checkName(name))),
    fork: (c, source: string, name: string, opts?: ForkOpts) => action(async () => {
      const runFork = () => forkRepo(namespaceOf(c), rivetHost(c.client<Registry>().repo, c.key[0] ?? ""), c.key[0] ?? "", checkName(source), checkName(name), forkOpts(opts));
      let forked;

      try {
        forked = await runFork();
      } catch (e) {
        if (!(e instanceof RetryableCloneError)) throw e;

        forked = await runFork();
      }

      return { ...createResult(forked.repo, forked.token, repoRemoteUrl(c, forked.repo.name)), forkedFrom: source, mode: forked.mode, forkMs: forked.forkMs };
    }),
    createToken: (c, repo: string, scope?: "read" | "write", ttl?: number) => action(() => namespaceOf(c).createToken(checkName(repo), checkScope(scope), checkTtl(ttl))),
    listTokens: (c, repo: string) => action(() => namespaceOf(c).listTokens(checkName(repo))),
    revokeToken: (c, repo: string, tokenOrId: string) => action(() => namespaceOf(c).revokeToken(checkName(repo), checkText(tokenOrId, "tokenOrId"))),
    gitRoute: (c, name: string, token: string | null): Promise<RepoRoute> => action(async () => {
      const { id, access } = await namespaceOf(c).gitRoute(checkName(name), token === null ? null : checkText(token, "token"));

      return { id, access: access === null ? null : access.write ? "write" : "read" };
    }),
    pushed: (c, id: string, at: string) => namespaceOf(c).pushed(checkText(id, "id"), checkText(at, "at")),
  },
});
