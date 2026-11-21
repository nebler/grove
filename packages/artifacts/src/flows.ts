// Artifacts' operations that span the namespace and its repos: each records its operation in
// the namespace, has the host do the work on the repo's incarnation, then finishes. Hosts give
// the work (`RepoHost`) and the namespace's state (`NamespaceState`: a local Namespace, or a
// stub calling one elsewhere).
import { BusyError, LimitError, type Repository } from "grove-store";
import { fail } from "./errors.js";
import type { CheckedCreate, CheckedFork, ForkPolicy } from "./input.js";
import { LEASE_MS, type Namespace, type Operation, type RepoRow, type TokenResult } from "./namespace.js";

export type NamespaceState = Pick<Namespace, "begin" | "renew" | "finish" | "abandon" | "get" | "beginDelete" | "finishDelete" | "doomed">;

/** What a host's fork of a repo's database came to. */
export type ForkOutcome = "forked" | "too-deep";

/** The work only a host can do on a repo's database, addressed by its incarnation's id. Each id is made once, by one runner. */
export interface RepoHost {
  /** Makes the empty database of `id`, with its settings. */
  init(id: string, opts: { defaultBranch: string; readOnly: boolean; inheritedDefault?: boolean }): Promise<void>;
  /**
   * Forks `from`'s database into `to`'s, then applies `policy` (`applyForkPolicy`) before it
   * resolves. "too-deep": the host refuses to fork this one, and nothing was made; it gets cloned.
   */
  fork(from: string, to: string, policy: ForkPolicy): Promise<ForkOutcome>;
  /**
   * Fills `to`, made empty by `init`, with `from`'s `Repository.bundle`, through `to`'s
   * `Repository.unbundle`, then applies `policy`. The store's LimitError if `from` is over the
   * clone cap (one push's limits), with nothing stored.
   */
  clone(from: string, to: string, policy: ForkPolicy): Promise<void>;
  /** Destroys the database of `id`, or what is left of it. Safe to repeat. */
  destroy(id: string): Promise<void>;
}

export interface Made {
  repo: RepoRow;
  token: TokenResult;
}

export interface Forked extends Made {
  mode: "fork" | "clone";
  /** How long the fork or clone itself took. */
  forkMs: number;
}

const LEASE_RENEW_INTERVAL_MS = LEASE_MS / 3;

async function destroyDoomed(ns: NamespaceState, host: RepoHost, id: string) {
  await host.destroy(id);
  await ns.finishDelete(id);
}

/**
 * Runs `work` with `o`'s lease renewed every third of its length, so a delete or a retry doesn't
 * replace a runner waiting on a slow host (a large fork). A renewal that fails is not an error:
 * `finish` checks the lease.
 */
async function withLeaseRenewal<T>(ns: NamespaceState, operation: Operation, work: () => Promise<T>): Promise<T> {
  const timer = setInterval(() => {
    ns.renew(operation).catch(() => undefined);
  }, LEASE_RENEW_INTERVAL_MS);

  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

/** Runs a make's host work and finishes it; on any failure its incarnation is abandoned and destroyed. */
async function runMakeOperation<T>(ns: NamespaceState, host: RepoHost, operation: Operation, work: () => Promise<T>): Promise<T & Made> {
  // A destroy that fails leaves a tombstone, for finishDeletes.
  if (operation.replaced !== undefined) await destroyDoomed(ns, host, operation.replaced).catch(() => undefined);

  try {
    const extra = await withLeaseRenewal(ns, operation, work);

    return { ...extra, ...(await ns.finish(operation)) };
  } catch (e) {
    if (await ns.abandon(operation)) await destroyDoomed(ns, host, operation.id).catch(() => undefined);

    throw e;
  }
}

export async function createRepo(ns: NamespaceState, host: RepoHost, name: string, opts: CheckedCreate): Promise<Made> {
  const operation = await ns.begin(name, "create", { description: opts.description, defaultBranch: opts.defaultBranch, readOnly: opts.readOnly, fork: null });

  return runMakeOperation(ns, host, operation, async () => {
    await host.init(operation.id, { defaultBranch: opts.defaultBranch, readOnly: opts.readOnly });

    return {};
  });
}

/**
 * Forks `source` into `name` with the host's fork (copy-on-write, all refs and objects). When
 * the host refuses (too deep), the new repo is a clone instead: made empty, then given one pack
 * of everything the source's refs reach. `sourceId`, from a handle, holds the fork to the
 * incarnation the handle was read as.
 */
export async function forkRepo(ns: NamespaceState, host: RepoHost, namespace: string, source: string, name: string, opts: CheckedFork, sourceId?: string): Promise<Forked> {
  const src = await ns.get(source, sourceId);

  const operation = await ns.begin(name, "fork", {
    description: opts.description ?? src.description,
    defaultBranch: src.default_branch,
    readOnly: opts.readOnly,
    fork: { source: `artifacts:${namespace}/${source}`, sourceId: src.id, defaultBranchOnly: opts.defaultBranchOnly },
  });

  const policy: ForkPolicy = { readOnly: opts.readOnly, defaultBranchOnly: opts.defaultBranchOnly };

  return runMakeOperation(ns, host, operation, async () => {
    const started = performance.now();

    if ((await host.fork(src.id, operation.id, policy)) === "forked") return { mode: "fork" as const, forkMs: Math.round(performance.now() - started) };

    await host.init(operation.id, { defaultBranch: src.default_branch, readOnly: false, inheritedDefault: true });

    try {
      await host.clone(src.id, operation.id, policy);
    } catch (e) {
      if (e instanceof BusyError) fail("UPSTREAM_UNAVAILABLE", e.message);

      if (e instanceof LimitError) fail("INVALID_INPUT", `repo ${source} is too large to fork this deep, where a fork is a clone: ${e.message}`);

      throw e;
    }

    return { mode: "clone" as const, forkMs: Math.round(performance.now() - started) };
  });
}

/** Deletes `name`: false if there is no such repo. */
export async function deleteRepo(ns: NamespaceState, host: RepoHost, name: string): Promise<boolean> {
  const id = await ns.beginDelete(name);

  if (id === null) return false;

  await destroyDoomed(ns, host, id);

  return true;
}

/**
 * A host's recovery: destroys every incarnation `doomed` names, each on its own. Those are the
 * deletes and failed makes a crash or a failed destroy stopped, and the makes whose lease lapsed
 * (their runner died). One whose destroy fails stays a tombstone for the next try and doesn't
 * stop the others. Returns the failures.
 */
export async function finishDeletes(ns: NamespaceState, host: RepoHost): Promise<Error[]> {
  const failed: Error[] = [];

  for (const id of await ns.doomed()) await destroyDoomed(ns, host, id).catch((e: Error) => failed.push(e));

  return failed;
}

/** Applies a fork's options to the new repo, as its last write: only the default branch kept, read-only or not (Repository.seal). */
export async function applyForkPolicy(repo: Repository, policy: ForkPolicy): Promise<void> {
  await repo.seal({ readOnly: policy.readOnly, defaultBranchOnly: policy.defaultBranchOnly });
}
