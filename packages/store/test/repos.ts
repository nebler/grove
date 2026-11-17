// What the Repository tests share: a repository on in-memory SQLite, a git source, and pushing
// and fetching as git does.
import { type Allowance, Budget, fetchBudget, pushBudget } from "../src/budget.js";
import { Repository } from "../src/repository.js";
import type { Hooks } from "../src/seams.js";
import type { Sql } from "../src/sql.js";
import { Git } from "./oracle.js";
import { memorySql } from "./sqlite.js";

const ALL: Allowance = { body: Infinity, lines: Infinity, commands: Infinity, objects: Infinity, inflate: Infinity, read: Infinity, special: Infinity, reach: Infinity, entries: Infinity, refs: Infinity };

/** A budget with no bound but the ones `over` sets. */
export const budgetOf = (over: Partial<Allowance> = {}) => new Budget({ ...ALL, ...over });

export const text = (b: Uint8Array | null) => (b === null ? null : Buffer.from(b).toString("utf8"));
export const author = { name: "agent", email: "agent@grove" };

export async function newRepo(sql: Sql = memorySql(), hooks: Hooks = {}): Promise<Repository> {
  const repo = new Repository(sql, { hooks, limits: { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

  await repo.init({ defaultBranch: "main" });

  return repo;
}

/** A git repository with two commits on main, a branch and an annotated tag. */
export function source(): Git {
  const git = new Git();

  git.write("README.md", "hello\n");
  git.write("a/b/deep.txt", "deep\n");
  git.commit("first");
  git.write("README.md", "hello again\n");
  git.commit("second");
  git.run("branch", "feature");
  git.run("tag", "-a", "v1", "-m", "tag");

  return git;
}

/** Pushes `git`'s revisions to `repo` as git would: a pack of all of them, then each ref (`ref` or `ref=rev`) created. */
export async function push(git: Git, repo: Repository, refs: string[]) {
  const pairs = refs.map((r) => {
    const [name = r, rev = r] = r.split("=");

    return { name: name.startsWith("refs/") ? name : `refs/heads/${name}`, rev };
  });

  const pack = git.pack(pairs.map((p) => p.rev), "--delta-base-offset");

  return repo.receive(pack, pairs.map((p) => ({ name: p.name, expect: null, to: git.run("rev-parse", p.rev) })), pushBudget(repo.limits));
}

/** Reads a pack `repo` sends into a fresh git repository, which fsck checks; returns its object count. */
export async function fetchInto(repo: Repository, want: string[], common: string[] = [], thin = false): Promise<{ objects: number; pack: Buffer }> {
  const stream = await repo.send(want, common, { ofs: true, thin }, fetchBudget());
  const parts: Buffer[] = [];

  for await (const c of stream.chunks) parts.push(c);

  return { objects: stream.objects, pack: Buffer.concat(parts) };
}

