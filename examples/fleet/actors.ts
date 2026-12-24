import { Fleet, type FleetMetrics, type Replacement, replaceEverywhere } from "grove-fleet";
import { gitHttp } from "grove-git";
import { Repository } from "grove-store";
import { UserError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { sampleCommits } from "./sample.js";

export type Files = Record<string, string>;

export interface Written {
  expect: string | null;
  message: string;
  files: Files;
}

interface FleetVars {
  fleet: Fleet | null;
}

interface SingleVars {
  repo: Repository | null;
}

const ACCESS = { read: true, write: true };
const SLEEP_MS = Number(process.env.SLEEP_MS ?? 30_000);

const text = (bytes: Uint8Array | null) => (bytes === null ? null : Buffer.from(bytes).toString("utf8"));

const committed = async (repo: Repository, { expect, message, files }: Written) => (await repo.commit({ expect, message, changes: files })).commit;

async function written(repo: Repository, commits: Written[], from: string | null = null): Promise<string | null> {
  let tip = from;

  for (const commit of commits) tip = await committed(repo, { ...commit, expect: tip });

  return tip;
}

const edited = async (repo: Repository, i: number) => written(repo, sampleCommits(i).slice(1), await repo.resolve("main"));

const databaseBytes = "SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS n";

function present<T>(value: T | null): T {
  if (value === null) throw new UserError("the actor is not awake", { code: "asleep" });

  return value;
}

export const fleet = actor({
  options: { sleepTimeout: SLEEP_MS, actionTimeout: 120_000 },
  db: db({ onMigrate: (sql) => new Fleet(sql).migrate() }),
  createVars: (): FleetVars => ({ fleet: null }),
  onWake: (c) => {
    c.vars.fleet = new Fleet(c.db);
  },
  onRequest: async (c, req) => {
    const name = /\/([^/]+)\.git\//.exec(new URL(req.url).pathname)?.[1];

    if (name === undefined) return new Response("not found\n", { status: 404 });

    const repo = await present(c.vars.fleet).repository(name);
    const { response, push } = await gitHttp(repo, req, ACCESS);

    if (push?.moved.length) c.waitUntil(repo.gc().then(() => undefined));

    return response;
  },
  actions: {
    fork: async (c, from: string, name: string) => void (await present(c.vars.fleet).fork(from, name)),
    create: async (c, name: string) => void (await present(c.vars.fleet).create(name)),
    seed: async (c, name: string, commits: Written[]) => written(await present(c.vars.fleet).create(name), commits),
    seedTemplate: async (c, name: string) => written(await present(c.vars.fleet).create(name), sampleCommits(0).slice(0, 1)),
    copySample: async (c, name: string, i: number) => edited(await present(c.vars.fleet).fork("template", name), i),
    seedSample: async (c, name: string, i: number) => written(await present(c.vars.fleet).create(name), sampleCommits(i)),
    commit: async (c, name: string, input: Written) => committed(await present(c.vars.fleet).repository(name), input),
    read: async (c, name: string, path: string) => text(await (await present(c.vars.fleet).repository(name)).read("main", path)),
    idOf: async (c, name: string, path: string) => (await (await present(c.vars.fleet).repository(name)).stat("main", path))?.oid ?? null,
    typeOf: async (c, name: string, oid: string) => (await present(c.vars.fleet).repository(name)).typeOf(oid),
    tip: async (c, name: string) => (await present(c.vars.fleet).repository(name)).resolve("main"),
    fix: async (c, replacement: Replacement) => {
      const { replaced, failed } = await present(c.vars.fleet).replaceEverywhere(replacement);

      return { replaced: replaced.length, failed };
    },
    everHeld: (c, oid: string) => present(c.vars.fleet).everHeld(oid),
    remove: (c, name: string) => present(c.vars.fleet).remove(name),
    metrics: (c): Promise<FleetMetrics> => present(c.vars.fleet).metrics(),
  },
});

export const single = actor({
  options: { sleepTimeout: SLEEP_MS, actionTimeout: 120_000 },
  db: db({ onMigrate: (sql) => new Repository(sql).migrate() }),
  createVars: (): SingleVars => ({ repo: null }),
  onCreate: (c) => new Repository(c.db).init({ defaultBranch: "main" }),
  onWake: (c) => {
    c.vars.repo = new Repository(c.db);
  },
  onRequest: async (c, req) => (await gitHttp(present(c.vars.repo), req, ACCESS)).response,
  actions: {
    seedSample: (c, i: number) => written(present(c.vars.repo), sampleCommits(i)),
    seedTemplate: (c) => written(present(c.vars.repo), sampleCommits(0).slice(0, 1)),
    editSample: (c, i: number) => edited(present(c.vars.repo), i),
    commit: (c, input: Written) => committed(present(c.vars.repo), input),
    read: async (c, path: string) => text(await present(c.vars.repo).read("main", path)),
    typeOf: (c, oid: string) => present(c.vars.repo).typeOf(oid),
    tip: (c) => present(c.vars.repo).resolve("main"),
    idOf: async (c, path: string) => (await present(c.vars.repo).stat("main", path))?.oid ?? null,
    fix: async (c, replacement: Replacement) => {
      const { replaced, failed } = await replaceEverywhere(["it"], () => Promise.resolve(present(c.vars.repo)), replacement);

      if (failed[0]) throw new UserError(failed[0].reason, { code: "not_fixed" });

      return replaced.length;
    },
    databaseBytes: async (c) => Number((await c.db.execute<{ n: number }>(databaseBytes))[0]?.n ?? 0),
  },
});
