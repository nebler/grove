// One Artifacts namespace = one Rivet actor: a grove-artifacts Namespace on the actor's SQLite,
// with Rivet as the host that makes, forks, clones and destroys the repo actors.
import {
  type CreateOpts, type ForkOpts, type ForkPolicy, type ListOpts, Namespace, type RepoHost, checkName, checkScope, checkText, checkTtl,
  createOpts, createRepo, createResult, deleteRepo, finishDeletes, forkOpts, forkRepo, listOpts, listResult, repoInfo,
} from "grove-artifacts";
import { BusyError, LimitError, type Sql } from "grove-store";
import { RivetError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { action } from "./errors.js";
import { actorLog } from "./log.js";
import { retryingOverload } from "./overload.js";
import type { Registry } from "./registry.js";
import type { RepoInput } from "./repo.js";

const PUBLIC_URL = process.env.GROVE_PUBLIC_URL ?? "http://127.0.0.1:8787";
const NAMESPACE_ACTION_TIMEOUT_MS = 10 * 60_000;
const ERROR_TEXT_LIMIT = 300;

interface NamespaceVars {
  ns: Namespace | null;
}

function namespaceOf(c: { db: Sql; vars: NamespaceVars }): Namespace {
  c.vars.ns ??= new Namespace(c.db);

  return c.vars.ns;
}

/** What the host uses of a client's repo actors (typing it from the registry would be circular). */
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

/**
 * A clone whose request failed in the new repo's actor. Under load the engine once answered
 * "overloaded" to one of the clone's writes and closed the actor. The make then failed whole: its
 * repo was destroyed and its name freed, so it is safe to start over on a new incarnation.
 */
class RetryableCloneError extends Error {}

export async function sealRepo(handle: Pick<RepoHandle, "seal">, policy: ForkPolicy): Promise<void> {
  try {
    await retryingOverload(() => handle.seal(policy));
  } catch (e) {
    if (RivetError.isRivetError(e) && e.code === "UPSTREAM_UNAVAILABLE") throw new BusyError(e.message);

    throw e;
  }
}

/** Rivet as the host: repo actors keyed [namespace, incarnation id]. */
export function rivetHost(repos: RepoActors, ns: string): RepoHost {
  return {
    init: async (id, opts) => {
      await repos.getOrCreate([ns, id], { createWithInput: opts }).resolve();
    },
    fork: async (from, to, policy) => {
      const source = await repos.get([ns, from]).resolve();

      try {
        await retryingOverload(() => repos.fork(source, { key: [ns, to] }));
      } catch (e) {
        if (!RivetError.isRivetError(e)) throw e;

        if (e.code === "fork_too_deep") return "too-deep";

        // The key is a new incarnation's, which nothing else forks into, so a duplicate can only
        // be an earlier try of this call that made the child though its answer was an error.
        // Not seen after an overload (repros/02-fork-ambiguity.mjs: 46 refusals in 4,080 forks,
        // none left a child); RivetKit's client says a timed-out fork can leave one.
        if (e.code !== "duplicate_key") throw e;
      }

      // Not in onFork, which runs at the fork's first start with a few seconds for it: keeping
      // only the default branch walks what it reaches. Nothing reads the fork before it is ready.
      await sealRepo(repos.get([ns, to]), policy);

      return "forked";
    },
    // Over the repo actor's HTTP, as a push is: the new repo pulls the source's bundle (repo.ts).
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
        if (!(RivetError.isRivetError(e) && e.code === "not_found")) throw e;
      }
    },
  };
}

const repoRemoteUrl = (c: { key: string[] }, name: string) => `${PUBLIC_URL}/${c.key[0] ?? ""}/${name}.git`;

export const namespace = actor({
  // A fork that falls back to a clone runs inside one fork call; a large repo takes a while.
  options: { actionTimeout: NAMESPACE_ACTION_TIMEOUT_MS },
  createVars: (): NamespaceVars => ({ ns: null }),
  db: db({ onMigrate: (d) => new Namespace(d).migrate() }),
  // The flows run in this actor, so a restart ended every runner: their makes are abandoned, and
  // destroyed with the deletes a crash interrupted.
  onWake: async (c) => {
    await namespaceOf(c).abandonMakes();

    // One that fails stays a tombstone for the next wake; the rest go on.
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
    /** Cloudflare's `info()` on a handle: a fresh lookup, of the incarnation `id` the handle was read as only. */
    info: (c, name: string, id: string) => action(async () => {
      const row = await namespaceOf(c).get(checkName(name), checkText(id, "id"));

      return repoInfo(row, repoRemoteUrl(c, row.name));
    }),
    // From the rows alone: listing wakes no repo.
    list: (c, opts?: ListOpts) => action(async () => listResult(await namespaceOf(c).list(listOpts(opts)))),
    /** The incarnation id a repo's actor is keyed by: the front door's lookup. */
    repoId: (c, name: string) => action(async () => (await namespaceOf(c).get(checkName(name))).id),
    delete: (c, name: string) => action(() => deleteRepo(namespaceOf(c), rivetHost(c.client<Registry>().repo, c.key[0] ?? ""), checkName(name))),
    fork: (c, source: string, name: string, opts?: ForkOpts) => action(async () => {
      const runFork = () => forkRepo(namespaceOf(c), rivetHost(c.client<Registry>().repo, c.key[0] ?? ""), c.key[0] ?? "", checkName(source), checkName(name), forkOpts(opts));
      let forked;

      try {
        forked = await runFork();
      } catch (e) {
        if (!(e instanceof RetryableCloneError)) throw e;

        // Started over once, on a new incarnation.
        forked = await runFork();
      }

      return { ...createResult(forked.repo, forked.token, repoRemoteUrl(c, forked.repo.name)), forkedFrom: source, mode: forked.mode, forkMs: forked.forkMs };
    }),
    createToken: (c, repo: string, scope?: "read" | "write", ttl?: number) => action(() => namespaceOf(c).createToken(checkName(repo), checkScope(scope), checkTtl(ttl))),
    listTokens: (c, repo: string) => action(() => namespaceOf(c).listTokens(checkName(repo))),
    revokeToken: (c, repo: string, tokenOrId: string) => action(() => namespaceOf(c).revokeToken(checkName(repo), checkText(tokenOrId, "tokenOrId"))),
    /** A repo actor's check on every git request: what the token allows on its incarnation, or null. */
    checkToken: (c, id: string, token: string) => namespaceOf(c).checkToken(id, token),
    /** A repo actor's note that a push moved a ref of incarnation `id` at `at`. */
    pushed: (c, id: string, at: string) => namespaceOf(c).pushed(checkText(id, "id"), checkText(at, "at")),
  },
});
