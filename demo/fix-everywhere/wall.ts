import { Fleet } from "grove-fleet";
import { gitHttp } from "grove-git";
import { NotFoundError, type Repository } from "grove-store";
import { UserError, actor, setup } from "rivetkit";
import { db } from "rivetkit/db";
import { type App, FIXED, HOLED, appAt, appsOf, blobId, notesPath, stepsOf, templateFiles } from "./apps.js";

const TEMPLATE = "template";
const MAIN = "main";
const AT_ONCE = 32;
const OWNER = { name: "Shop owner", email: "owner@example.com" };
const PLATFORM = { name: "Platform", email: "platform@example.com" };

export type State = "open" | "fixed" | "own";

export interface Landed {
  index: number;
  commit: string;
}

export interface Replaced {
  has: number;
  searchMs: number;
  ms: number;
  landed: Landed[];
  failed: { name: string; reason: string }[];
}

export interface History {
  commits: { oid: string; message: string; by: string }[];
  files: string[];
  notes: string;
  path: string;
}

interface Vars {
  fleet: Fleet | null;
}

const TYPES = new Map([["html", "text/html"], ["css", "text/css"], ["js", "text/javascript"], ["md", "text/plain"]]);

const SIDES = {
  fix: { from: HOLED, to: FIXED, message: "Security fix: show visitors' notes as text\n\nA note could hold HTML, and the page ran it." },
  reopen: { from: FIXED, to: HOLED, message: "Put the hole back, to show the fix again" },
};

export type Side = keyof typeof SIDES;

function awake(fleet: Fleet | null): Fleet {
  if (!fleet) throw new UserError("the wall is not awake", { code: "asleep" });

  return fleet;
}

async function inTurn<T>(items: T[], step: (item: T) => Promise<void>): Promise<void> {
  const left = items.values();

  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (const item of left) await step(item);
  }));
}

async function existing(fleet: Fleet, name: string): Promise<Repository | null> {
  try {
    return await fleet.repository(name);
  } catch (e) {
    if (e instanceof NotFoundError) return null;

    throw e;
  }
}

async function template(fleet: Fleet): Promise<void> {
  const repo = await existing(fleet, TEMPLATE) ?? await fleet.create(TEMPLATE);

  if (await repo.resolve(MAIN) === null) await repo.commit({ expect: null, author: PLATFORM, message: "A small website", changes: templateFiles() });
}

async function build(fleet: Fleet, app: App): Promise<void> {
  const steps = stepsOf(app);
  const old = await existing(fleet, app.name);

  if (old && (await old.log(MAIN, { limit: steps.length + 1 })).length > steps.length) return;

  if (old) await fleet.remove(app.name);

  const repo = await fleet.fork(TEMPLATE, app.name);

  for (const step of steps) await repo.commit({ expect: await repo.resolve(MAIN), author: OWNER, ...step });
}

async function stateOf(fleet: Fleet, app: App): Promise<State> {
  const oid = (await (await fleet.repository(app.name)).stat(MAIN, notesPath(app)))?.oid;

  return oid === blobId(FIXED) ? "fixed" : oid === blobId(HOLED) ? "open" : "own";
}

const plain = (message: string, status = 404) => new Response(`${message}\n`, { status });

async function file(repo: Repository, path: string): Promise<Response> {
  const bytes = await repo.read(MAIN, path);

  if (!bytes) return plain("no such file");

  const type = TYPES.get(path.split(".").at(-1) ?? "") ?? "application/octet-stream";

  return new Response(Buffer.from(bytes), {
    headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "access-control-allow-origin": "*", "content-security-policy": "sandbox allow-scripts allow-forms" },
  });
}

export const wall = actor({
  options: { sleepTimeout: 600_000, actionTimeout: 300_000 },
  db: db({ onMigrate: (sql) => new Fleet(sql).migrate() }),
  createVars: (): Vars => ({ fleet: null }),
  onWake: (c) => {
    c.vars.fleet = new Fleet(c.db);
  },
  onRequest: async (c, req) => {
    const [, kind, name = "", ...rest] = decodeURIComponent(new URL(req.url).pathname).split("/");
    const repo = await existing(awake(c.vars.fleet), kind === "git" ? name.replace(/\.git$/, "") : name);

    if (!repo) return plain("no such app");

    return kind === "git" ? (await gitHttp(repo, req, { read: true, write: false })).response : file(repo, rest.join("/") || "index.html");
  },
  actions: {
    build: async (c, count: number) => {
      const fleet = awake(c.vars.fleet);
      let built = 0;

      await template(fleet);
      await inTurn(appsOf(count), async (app) => {
        await build(fleet, app);
        c.broadcast("built", ++built);
      });
    },
    states: async (c, count: number): Promise<State[]> => {
      const states: State[] = [];

      await inTurn([...appsOf(count).entries()], async ([i, app]) => {
        states[i] = await stateOf(awake(c.vars.fleet), app);
      });

      return states;
    },
    replace: async (c, side: Side, count: number): Promise<Replaced> => {
      const fleet = awake(c.vars.fleet);
      const { from, to, message } = SIDES[side];
      const indexes = new Map(appsOf(count).map((app, i) => [app.name, i]));
      const landed: Landed[] = [];
      const start = performance.now();
      const has = (await fleet.everHeld(blobId(from))).filter((name) => indexes.has(name)).length;
      const searched = performance.now();

      const { failed } = await fleet.replaceEverywhere({ oid: blobId(from), content: to, message, author: PLATFORM }, {
        onReplaced: ({ name, commit }) => {
          const index = indexes.get(name);

          if (index === undefined) return;

          landed.push({ index, commit });
          c.broadcast("landed", { index, commit });
        },
      });

      return { has, searchMs: searched - start, ms: performance.now() - searched, landed, failed };
    },
    history: async (c, index: number): Promise<History> => {
      const app = appAt(index);
      const repo = await awake(c.vars.fleet).repository(app.name);
      const path = notesPath(app);
      const [commits, files, notes] = await Promise.all([repo.log(MAIN, { limit: 12 }), repo.filePaths(MAIN), repo.read(MAIN, path)]);

      return {
        commits: commits.map(({ oid, message, author }) => ({ oid, message: message.split("\n")[0] ?? "", by: author.replace(/ <.*/, "") })),
        files,
        notes: Buffer.from(notes ?? []).toString("utf8"),
        path,
      };
    },
    size: async (c) => (await awake(c.vars.fleet).metrics()).databaseBytes,
  },
});

export const registry = setup({ use: { wall } });
