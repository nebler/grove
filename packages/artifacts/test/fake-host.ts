// A fake host whose repos are real Repositories, for the flows' tests: a fork copies through a
// bundle, as a clone does, and any step can be paused or made to fail once, to force a schedule.
import assert from "node:assert/strict";
import { type Limits, Repository, callBudget, fetchBudget, pushBudget, unlimited } from "grove-store";
import { memorySql } from "grove-store/testing";
import { type ForkOutcome, type RepoHost, applyForkPolicy, createRepo } from "../src/flows.js";
import { type ForkPolicy, createOpts, forkPolicy } from "../src/input.js";
import { Namespace } from "../src/namespace.js";

type Step = "init" | "fork" | "clone" | "seal" | "destroy";

interface Pause {
  /** Resolves once the paused call is there. */
  reached: Promise<void>;
  release: () => void;
}

/** Repos in memory, by incarnation id. A fork of a repo already `maxDepth` forks deep is refused. */
export class FakeHost implements RepoHost {
  readonly repos = new Map<string, Repository>();
  readonly depth = new Map<string, number>();
  failNext: Step | null = null;
  /** The limits of the repos it makes from now on. */
  limits: Limits = unlimited;
  /** Destroy as OpenOrange does: empty the repo, which stays. */
  wipes = false;
  readonly #paused = new Map<Step, { reached: () => void; go: Promise<void> }>();

  constructor(readonly maxDepth = 16) {}

  /** The next call of `step` waits at its start until `release`; `reached` resolves once it is there. */
  pause(step: Step): Pause {
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    this.#paused.set(step, { reached: reached.resolve, go: go.promise });

    return { reached: reached.promise, release: go.resolve };
  }

  async #at(step: Step) {
    const p = this.#paused.get(step);

    if (p) {
      this.#paused.delete(step);
      p.reached();
      await p.go;
    }

    if (this.failNext !== step) return;

    this.failNext = null;
    throw new Error(`${step} crashed`);
  }

  repo(id: string): Repository {
    const r = this.repos.get(id);

    assert.ok(r, `no repo ${id}`);

    return r;
  }

  async init(id: string, opts: { defaultBranch: string; readOnly: boolean }) {
    await this.#at("init");

    const r = this.repos.get(id) ?? new Repository(memorySql(), { limits: this.limits });

    await r.init(opts);
    this.repos.set(id, r);
  }

  /** As OpenOrange's host does: fork the database (here by copying what its refs reach), then apply the policy. */
  async fork(from: string, to: string, policy: ForkPolicy): Promise<ForkOutcome> {
    if ((this.depth.get(from) ?? 0) >= this.maxDepth) return "too-deep";

    await this.#at("fork");

    const target = new Repository(memorySql(), { limits: this.limits });

    await target.init({ defaultBranch: (await this.repo(from).settings()).defaultBranch });
    this.repos.set(to, target);
    await target.unbundle(await this.repo(from).bundle(fetchBudget()), pushBudget(target.limits));
    this.depth.set(to, (this.depth.get(from) ?? 0) + 1);
    await this.#at("seal");
    // The policy travels as a host's request does (JSON), and the repo checks it on arrival.
    await applyForkPolicy(target, forkPolicy(JSON.parse(JSON.stringify(policy))));

    return "forked";
  }

  async clone(from: string, to: string, policy: ForkPolicy) {
    await this.#at("clone");

    const target = this.repo(to);

    await target.unbundle(await this.repo(from).bundle(fetchBudget()), pushBudget(target.limits));
    await this.#at("seal");
    await applyForkPolicy(target, policy);
  }

  async destroy(id: string) {
    await this.#at("destroy");

    // OpenOrange can't destroy a repo's object: it empties it in place.
    if (this.wipes) await this.repos.get(id)?.clear();
    else this.repos.delete(id);
  }
}

export async function setup() {
  const ns = new Namespace(memorySql());

  await ns.migrate();

  return { ns, host: new FakeHost() };
}

/** The host's repo behind the ready repo `name`. */
export const repoOf = async (s: { ns: Namespace; host: FakeHost }, name: string) => s.host.repo((await s.ns.get(name)).id);

/** What assert.throws and assert.rejects match an ArtifactsError of `c` by. */
export const code = (c: string) => ({ name: "ArtifactsError", code: c });

/** A ready repo `src` with main and a branch `feature` at one commit. */
export async function withSource() {
  const s = await setup();

  await createRepo(s.ns, s.host, "src", createOpts({ description: "source" }));

  const src = await repoOf(s, "src");
  const { commit } = await src.commit({ changes: { a: "1" }, message: "1" }, callBudget(src.limits));

  await src.updateRefs([{ name: "refs/heads/feature", expect: null, to: commit }], callBudget(src.limits));

  return { ...s, src, commit };
}

/** Ready repos `a` and `b`, each with a commit. */
export async function withTwoSources() {
  const s = await setup();

  for (const name of ["a", "b"]) {
    await createRepo(s.ns, s.host, name, createOpts({}));
    await (await repoOf(s, name)).commit({ changes: { [name]: name }, message: name }, callBudget(((await repoOf(s, name))).limits));
  }

  return s;
}

