// One Artifacts namespace = one Rivet actor: a grove-artifacts Namespace on the actor's SQLite,
// with Rivet as the host that makes, forks, copies and destroys the repo actors.
import {
  type CreateOpts, type ForkOpts, type ForkPolicy, type ListOpts, Namespace, type RepoHost, checkName, checkScope, checkText, checkTtl,
  createOpts, createRepo, createResult, deleteRepo, finishDeletes, forkOpts, forkRepo, listOpts, listResult, repoInfo,
} from "grove-artifacts";
import type { Sql } from "grove-store";
import { RivetError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { action } from "./errors.js";
import type { registry } from "./registry.js";
import type { RepoInput } from "./repo.js";

const PUBLIC_URL = process.env.GROVE_PUBLIC_URL ?? "http://127.0.0.1:8787";

interface NamespaceVars {
  ns: Namespace | null;
}

/** This actor's Namespace. */
function nsOf(c: { db: Sql; vars: NamespaceVars }): Namespace {
  c.vars.ns ??= new Namespace(c.db);

  return c.vars.ns;
}

/** What the host uses of a client's repo actors (typing it from the registry would be circular). */
interface RepoActors {
  get(key: string[]): RepoHandle;
  getOrCreate(key: string[], opts: { createWithInput: RepoInput }): RepoHandle;
  fork(actorId: string, opts: { key: string[]; input: ForkPolicy }): Promise<object>;
}

interface RepoHandle {
  resolve(): Promise<string>;
  copyFrom(source: string, policy: ForkPolicy): Promise<{ done: boolean }>;
  info(): Promise<{ lastPushAt: string | null }>;
  destroy(): Promise<boolean>;
}

/** Rivet as the host: repo actors keyed [namespace, incarnation id]. */
function rivetHost(repos: RepoActors, ns: string): RepoHost {
  return {
    init: async (id, opts) => {
      await repos.getOrCreate([ns, id], { createWithInput: opts }).resolve();
    },
    fork: async (from, to, policy) => {
      const source = await repos.get([ns, from]).resolve();

      try {
        await repos.fork(source, { key: [ns, to], input: policy });

        return "forked";
      } catch (e) {
        if (!RivetError.isRivetError(e)) throw e;

        if (e.code === "fork_too_deep") return "too-deep";

        // The key is taken: an earlier try already made this fork. Rivet makes one child per key.
        if (e.code === "duplicate_key") return "exists";

        throw e;
      }
    },
    copy: async (from, to, policy, keepAlive) => {
      const child = repos.getOrCreate([ns, to], { createWithInput: { defaultBranch: "main", readOnly: false } });

      while (!(await child.copyFrom(from, policy)).done) await keepAlive();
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

const remote = (c: { key: string[] }, name: string) => `${PUBLIC_URL}/${c.key[0] ?? ""}/${name}.git`;

export const namespace = actor({
  // A fork that falls back to a copy runs inside one fork call; a large repo takes a while.
  options: { actionTimeout: 10 * 60_000 },
  createVars: (): NamespaceVars => ({ ns: null }),
  db: db({ onMigrate: (d) => new Namespace(d).migrate() }),
  // The flows run in this actor, so a restart ended every runner: their makes can be resumed at
  // once, and the deletes a crash interrupted are finished.
  onWake: async (c) => {
    await nsOf(c).releaseLeases();
    await finishDeletes(nsOf(c), rivetHost(c.client<typeof registry>().repo, c.key[0] ?? ""));
  },
  actions: {
    create: (c, name: string, opts?: CreateOpts) => action(async () => {
      const { repo, token } = await createRepo(nsOf(c), rivetHost(c.client<typeof registry>().repo, c.key[0] ?? ""), checkName(name), createOpts(opts));

      return createResult(repo, token, remote(c, repo.name));
    }),
    get: (c, name: string) => action(async () => {
      const row = await nsOf(c).get(checkName(name));
      const live = await c.client<typeof registry>().repo.get([c.key[0] ?? "", row.id]).info();

      return { ...live, ...repoInfo(row, remote(c, row.name), live.lastPushAt) };
    }),
    list: (c, opts?: ListOpts) => action(async () => {
      const repos = c.client<typeof registry>().repo;
      const page = await nsOf(c).list(listOpts(opts));
      const pushed = await Promise.all(page.repos.map(async (r) => (await repos.get([c.key[0] ?? "", r.id]).info()).lastPushAt));

      return listResult(page, pushed);
    }),
    /** The incarnation id a repo's actor is keyed by: the front door's lookup. */
    repoId: (c, name: string) => action(async () => (await nsOf(c).get(checkName(name))).id),
    delete: (c, name: string) => action(() => deleteRepo(nsOf(c), rivetHost(c.client<typeof registry>().repo, c.key[0] ?? ""), checkName(name))),
    fork: (c, source: string, name: string, opts?: ForkOpts) => action(async () => {
      const f = await forkRepo(nsOf(c), rivetHost(c.client<typeof registry>().repo, c.key[0] ?? ""), c.key[0] ?? "", checkName(source), checkName(name), forkOpts(opts));

      return { ...createResult(f.repo, f.token, remote(c, f.repo.name)), forkedFrom: source, mode: f.mode, forkMs: f.forkMs };
    }),
    createToken: (c, repo: string, scope?: "read" | "write", ttl?: number) => action(() => nsOf(c).createToken(checkName(repo), checkScope(scope), checkTtl(ttl))),
    listTokens: (c, repo: string) => action(() => nsOf(c).listTokens(checkName(repo))),
    revokeToken: (c, repo: string, tokenOrId: string) => action(() => nsOf(c).revokeToken(checkName(repo), checkText(tokenOrId, "tokenOrId"))),
    /** A repo actor's check on every git request: what the token allows on its incarnation, or null. */
    checkToken: (c, id: string, token: string) => nsOf(c).checkToken(id, token),
  },
});
