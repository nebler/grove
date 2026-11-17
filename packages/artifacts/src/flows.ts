// Artifacts' operations that span the namespace and its repos: each records its operation in
// the namespace, has the host do the work on the repo's incarnation, then finishes. Hosts give
// the work (`RepoHost`) and the namespace's state (`NamespaceState`: a local Namespace, or a
// stub calling one elsewhere).
import { type Repository, fullRef } from "grove-store";
import { fail } from "./errors.js";
import type { CheckedCreate, CheckedFork, ForkPolicy } from "./input.js";
import type { Intent, Namespace, Operation, RepoRow, TokenResult } from "./namespace.js";

export type NamespaceState = Pick<Namespace, "begin" | "renew" | "becomeCopy" | "finish" | "abandon" | "get" | "beginDelete" | "finishDelete" | "doomed">;

/** What a host's fork of a repo's database came to. */
export type ForkOutcome = "forked" | "exists" | "too-deep";

/** The work only a host can do on a repo's database, addressed by its incarnation's id. */
export interface RepoHost {
  /** Makes the empty database of `id`, with its settings. Safe to repeat. */
  init(id: string, opts: { defaultBranch: string; readOnly: boolean }): Promise<void>;
  /**
   * Forks `from`'s database into `to`'s, with `policy` applied before it resolves. "exists": an
   * earlier try of this operation made it (no one else uses `to`). "too-deep": the host refuses
   * to fork this one; it gets copied.
   */
  fork(from: string, to: string, policy: ForkPolicy): Promise<ForkOutcome>;
  /** Copies `from` into the new `to` (see Repository.copyFrom), then applies `policy`. Resumable; calls `keepAlive` as it goes. */
  copy(from: string, to: string, policy: ForkPolicy, keepAlive: () => Promise<void>): Promise<void>;
  /** Destroys the database of `id`, or what is left of it. Safe to repeat. */
  destroy(id: string): Promise<void>;
}

export interface Made {
  repo: RepoRow;
  token: TokenResult;
}

export interface Forked extends Made {
  mode: "fork" | "copy";
  /** How long the fork or copy itself took. */
  forkMs: number;
}

async function destroyDoomed(ns: NamespaceState, host: RepoHost, id: string) {
  await host.destroy(id);
  await ns.finishDelete(id);
}

/** Runs a make's host work and finishes it; on any failure the runner lets go, and destroys what it made if a delete took the repo over meanwhile. */
async function make<T>(ns: NamespaceState, host: RepoHost, o: Operation, work: () => Promise<T>): Promise<T & Made> {
  try {
    const extra = await work();

    return { ...extra, ...(await ns.finish(o)) };
  } catch (e) {
    if (await ns.abandon(o)) await destroyDoomed(ns, host, o.id);

    throw e;
  }
}

export async function createRepo(ns: NamespaceState, host: RepoHost, name: string, opts: CheckedCreate): Promise<Made> {
  const o = await ns.begin(name, "create", { description: opts.description, defaultBranch: opts.defaultBranch, readOnly: opts.readOnly, fork: null });

  return make(ns, host, o, async () => {
    await host.init(o.id, { defaultBranch: o.intent.defaultBranch, readOnly: o.intent.readOnly });

    return {};
  });
}

/**
 * Forks `source` into `name` with the host's fork (copy-on-write, all refs and objects). When
 * the host refuses (too deep), the new repo is a copy instead; its row says so first, so a
 * retry resumes the copy. A retry goes on with the recorded intent, which it must match.
 */
export async function forkRepo(ns: NamespaceState, host: RepoHost, namespace: string, source: string, name: string, opts: CheckedFork): Promise<Forked> {
  const src = await ns.get(source);

  const intent: Intent = {
    description: opts.description ?? src.description,
    defaultBranch: src.default_branch,
    readOnly: opts.readOnly,
    fork: { source: `artifacts:${namespace}/${source}`, sourceId: src.id, defaultBranchOnly: opts.defaultBranchOnly },
  };

  const o = await ns.begin(name, "fork", intent);
  // begin resumes only a fork with this intent, so the recorded one has its source.
  const fork = o.intent.fork ?? fail("INTERNAL_ERROR", `repo ${name} is being made, not forked`);
  const policy: ForkPolicy = { readOnly: o.intent.readOnly, defaultBranchOnly: fork.defaultBranchOnly };

  return make(ns, host, o, async () => {
    const started = performance.now();
    let mode: "fork" | "copy" = o.state === "copying" ? "copy" : "fork";

    if (mode === "fork" && (await host.fork(fork.sourceId, o.id, policy)) === "too-deep") mode = "copy";

    if (mode === "copy") {
      if (o.state !== "copying") await ns.becomeCopy(o);

      await host.copy(fork.sourceId, o.id, policy, () => ns.renew(o));
    }

    return { mode, forkMs: Math.round(performance.now() - started) };
  });
}

/** Deletes `name`: false if there is no such repo. */
export async function deleteRepo(ns: NamespaceState, host: RepoHost, name: string): Promise<boolean> {
  const id = await ns.beginDelete(name);

  if (id === null) return false;

  await destroyDoomed(ns, host, id);

  return true;
}

/** Finishes the deletes a crash interrupted. Half-made repos wait for their caller's retry, or a delete. */
export async function finishDeletes(ns: NamespaceState, host: RepoHost): Promise<void> {
  for (const id of await ns.doomed()) await destroyDoomed(ns, host, id);
}

/** Applies a fork's options to the new repo: only the default branch kept, and read-only last. */
export async function applyForkPolicy(repo: Repository, policy: ForkPolicy): Promise<void> {
  // The source may have been read-only; the fork's refs are trimmed before its own setting lands.
  await repo.configure({ readOnly: false });

  if (policy.defaultBranchOnly) {
    const keep = fullRef((await repo.settings()).defaultBranch);
    const drop = [...(await repo.refs())].flatMap(([name, oid]) => (name === keep ? [] : [{ name, expect: oid, to: null }]));
    const { results } = await repo.updateRefs(drop);

    if (results.some((r) => !r.ok)) fail("INTERNAL_ERROR", "a fork's refs moved while it was being made");
  }

  await repo.configure({ readOnly: policy.readOnly });
  await repo.clearPushTime();
}
