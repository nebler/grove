import { BusyError, LimitError, type Repository } from "grove-store";
import { fail } from "./errors.js";
import type { CheckedCreate, CheckedFork, ForkPolicy } from "./input.js";
import { LEASE_MS, type Namespace, type Operation, type RepoRow, type TokenResult } from "./namespace.js";

export type NamespaceState = Pick<Namespace, "begin" | "renew" | "finish" | "abandon" | "get" | "beginDelete" | "finishDelete" | "doomed">;

export type ForkOutcome = "forked" | "too-deep";

export interface RepoHost {
  init(id: string, opts: { defaultBranch: string; readOnly: boolean; inheritedDefault?: boolean }): Promise<void>;
  fork(from: string, to: string, policy: ForkPolicy): Promise<ForkOutcome>;
  clone(from: string, to: string, policy: ForkPolicy): Promise<void>;
  destroy(id: string): Promise<void>;
}

export interface Made {
  repo: RepoRow;
  token: TokenResult;
}

export interface Forked extends Made {
  mode: "fork" | "clone";
  forkMs: number;
}

const LEASE_RENEW_INTERVAL_MS = LEASE_MS / 3;

async function destroyDoomed(ns: NamespaceState, host: RepoHost, id: string) {
  await host.destroy(id);
  await ns.finishDelete(id);
}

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

async function runMakeOperation<T>(ns: NamespaceState, host: RepoHost, operation: Operation, work: () => Promise<T>): Promise<T & Made> {
  if (operation.replaced !== undefined) await destroyDoomed(ns, host, operation.replaced).catch(() => undefined);

  try {
    const extra = await withLeaseRenewal(ns, operation, work);

    return { ...extra, ...(await ns.finish(operation)) };
  } catch (e) {
    const shouldDestroyIncarnation = await ns.abandon(operation);

    if (shouldDestroyIncarnation) await destroyDoomed(ns, host, operation.id).catch(() => undefined);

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

export async function deleteRepo(ns: NamespaceState, host: RepoHost, name: string): Promise<boolean> {
  const id = await ns.beginDelete(name);

  if (id === null) return false;

  await destroyDoomed(ns, host, id);

  return true;
}

export async function finishDeletes(ns: NamespaceState, host: RepoHost): Promise<Error[]> {
  const failed: Error[] = [];

  for (const id of await ns.doomed()) await destroyDoomed(ns, host, id).catch((e: Error) => failed.push(e));

  return failed;
}

export async function applyForkPolicy(repo: Repository, policy: ForkPolicy): Promise<void> {
  await repo.seal({ readOnly: policy.readOnly, defaultBranchOnly: policy.defaultBranchOnly });
}
