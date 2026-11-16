// Artifacts' operations that span the namespace and its repos: each records its intent in the
// namespace, has the host do the work, then finishes. Hosts give the work (`RepoHost`) and the
// namespace's state (`NamespaceState`: a local Namespace, or a stub calling one elsewhere).
import { type Repository, fullRef } from "grove-store";
import { fail } from "./errors.js";
import type { CheckedCreate, CheckedFork, ForkPolicy } from "./input.js";
import type { Namespace, RepoRow, TokenResult } from "./namespace.js";

export type NamespaceState = Pick<Namespace, "begin" | "becomeCopy" | "finish" | "abandon" | "get" | "beginDelete" | "finishDelete" | "pending">;

/** What a host's fork of a repo's database came to. */
export type ForkOutcome = "forked" | "exists" | "too-deep";

/** The work only a host can do: make, fork, copy and destroy the database behind a repo. */
export interface RepoHost {
  init(name: string, opts: { defaultBranch: string }): Promise<void>;
  /**
   * Forks `from`'s database into `to`'s, with `policy` applied before it resolves. "exists": an
   * earlier try already made it. "too-deep": the host refuses to fork this one; it gets copied.
   */
  fork(from: string, to: string, policy: ForkPolicy): Promise<ForkOutcome>;
  /** Copies `from` into the empty `to` (see Repository.copyFrom), then applies `policy`. Resumable. */
  copy(from: string, to: string, policy: ForkPolicy): Promise<void>;
  destroy(name: string): Promise<void>;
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

async function make<T>(ns: NamespaceState, name: string, work: () => Promise<T>): Promise<T & Made> {
  try {
    const extra = await work();

    return { ...extra, ...(await ns.finish(name)) };
  } catch (e) {
    await ns.abandon(name);
    throw e;
  }
}

export async function createRepo(ns: NamespaceState, host: RepoHost, name: string, opts: CheckedCreate): Promise<Made> {
  await ns.begin(name, "create", { ...opts, source: null });

  return make(ns, name, async () => {
    await host.init(name, { defaultBranch: opts.defaultBranch });

    return {};
  });
}

/**
 * Forks `source` into `name` with the host's fork (copy-on-write, all refs and objects). When
 * the host refuses (too deep), the new repo is a copy instead; its row says so first, so a
 * retry resumes the copy.
 */
export async function forkRepo(ns: NamespaceState, host: RepoHost, namespace: string, source: string, name: string, opts: CheckedFork): Promise<Forked> {
  const src = await ns.get(source);
  const intent = { description: opts.description ?? src.description, defaultBranch: src.default_branch, readOnly: opts.readOnly, source: `artifacts:${namespace}/${source}` };
  const row = await ns.begin(name, "fork", intent);

  const policy: ForkPolicy = { readOnly: opts.readOnly, defaultBranchOnly: opts.defaultBranchOnly };

  return make(ns, name, async () => {
    const started = performance.now();
    let mode: "fork" | "copy" = row.state === "copying" ? "copy" : "fork";

    if (mode === "fork" && (await host.fork(source, name, policy)) === "too-deep") mode = "copy";

    if (mode === "copy") {
      await ns.becomeCopy(name);
      await host.copy(source, name, policy);
    }

    return { mode, forkMs: Math.round(performance.now() - started) };
  });
}

export async function deleteRepo(ns: NamespaceState, host: RepoHost, name: string): Promise<boolean> {
  if (!(await ns.beginDelete(name))) return false;

  await host.destroy(name);
  await ns.finishDelete(name);

  return true;
}

/** Finishes the deletes a crash interrupted; half-made repos wait for their caller's retry. */
export async function finishDeletes(ns: NamespaceState, host: RepoHost): Promise<void> {
  for (const row of await ns.pending()) {
    if (row.state === "deleting") await deleteRepo(ns, host, row.name);
  }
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
