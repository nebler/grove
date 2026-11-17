// One repository = one Rivet actor: a grove-store Repository on the actor's SQLite. Git's smart
// HTTP is served from onRequest; the file API, refs and upkeep are actions; every ref change is
// broadcast as `branchMoved`.
import { LIMITS, type ForkPolicy, applyForkPolicy, commitInput, forkPolicy, refMoves } from "grove-artifacts";
import { type Access, type CommitInput, type Cursor, type RefChange, type RefMove, Repository, type Sql, callBudget, gitHttp } from "grove-store";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { action } from "./errors.js";
import { actorLog } from "./log.js";
import type { registry } from "./registry.js";
import { checkPageCache } from "./sqlite-settings.js";
import { pauseHooks, testHooksOn } from "./test-hooks.js";

// How long after a write that may have left objects no ref reaches (a refused or killed push, a
// deleted or rewound branch) a gc collects them. Many writes share one gc.
const GC_DELAY_MS = Number(process.env.GROVE_GC_DELAY_MS ?? 10 * 60_000);

// A fork or copy may hold its source's dead objects, a crash may leave objects in quarantine:
// collected soon after.
const GC_SOON_MS = 1000;

// A gc that waited too long for the requests under way (Repository.gc) tries again this soon.
const GC_RETRY_MS = 60_000;

// Each copyFrom call stops after this long so it stays well inside Rivet's action timeout.
const COPY_SLICE_MS = 20_000;

export interface RepoInput {
  defaultBranch: string;
  readOnly: boolean;
}

interface Vars {
  repo: Repository | null;
  pauseArmed: boolean;
}

interface BranchMoved {
  branch: string;
  from: string | null;
  to: string | null;
}

/** The part of the actor's context the helpers below use (inferring it from `repo` is circular). */
interface Ctx {
  db: Sql;
  vars: Vars;
  state: { gcAt: number };
  key: string[];
  schedule: { after(ms: number, action: string): Promise<string> };
  broadcast(name: "branchMoved", event: BranchMoved): void;
}

/** This actor's Repository: one for the actor's life, since its lock keeps gc apart from every request. */
function repoOf(c: Ctx): Repository {
  if (!c.vars.repo) {
    const log = actorLog(c.key);

    c.vars.repo = new Repository(c.db, { log, limits: LIMITS, hooks: pauseHooks(c.vars, log) });
  }

  return c.vars.repo;
}

function announce(c: Ctx, moved: RefChange[]) {
  for (const m of moved) c.broadcast("branchMoved", { branch: m.name, from: m.from, to: m.to });
}

/** Schedules a gc unless one is due by then; `gcAt` is actor state, which survives restarts as the schedule does. */
async function scheduleGc(c: Ctx, ms: number) {
  if (c.state.gcAt > Date.now() && c.state.gcAt <= Date.now() + ms) return;

  await c.schedule.after(ms, "gc");
  c.state.gcAt = Date.now() + ms;
}

/** After a write, and on wake: a gc if the repository says one is needed (Repository.needsGc). Safe to repeat. */
async function gcIfNeeded(c: Ctx, ms = GC_DELAY_MS) {
  if (await repoOf(c).needsGc()) await scheduleGc(c, ms);
}

function credentials(req: Request): string | null {
  const h = req.headers.get("x-grove-authorization") ?? "";

  if (h.startsWith("Bearer ")) return h.slice(7);

  if (!h.startsWith("Basic ")) return null;

  const s = Buffer.from(h.slice(6), "base64").toString();

  return s.slice(s.indexOf(":") + 1);
}

const NO_ACCESS: Access = { read: false, write: false };

/** What one action may make the repository do (grove-store's budget.ts): its input may be a user's. */
const call = () => callBudget(LIMITS);

export const repo = actor({
  state: { gcAt: 0 },
  createVars: (): Vars => ({ repo: null, pauseArmed: false }),
  db: db({ onMigrate: (d) => new Repository(d).migrate() }),
  onCreate: (c, input: RepoInput) => new Repository(c.db).init(input),
  // A push or a gc that a crash stopped half-way left objects in quarantine: collected soon, since
  // a ref move meanwhile may reach some of them, which by-id reads miss until gc releases them.
  onWake: async (c) => {
    checkPageCache((await c.db.nativeMetrics?.()) ?? null, actorLog(c.key));
    await gcIfNeeded(c, GC_SOON_MS);
  },
  onRequest: async (c, req) => {
    const url = new URL(req.url);

    // A copy of this repository reads it page by page (copyFrom). Only Rivet's gateway, which
    // takes the engine's token, reaches this path: the front door forwards git's paths alone.
    if (url.pathname.endsWith("/export")) {
      return new Response(new Uint8Array(await repoOf(c).exportPage(url.searchParams.get("cursor") ?? "")));
    }

    const [ns = "", id = ""] = c.key;
    const token = credentials(req);
    const access = token ? await c.client<typeof registry>().namespace.get([ns]).checkToken(id, token) : null;

    try {
      const { response, push } = await gitHttp(repoOf(c), req, access ?? NO_ACCESS);

      if (push?.moved.length) {
        announce(c, push.moved);
        // The namespace shows it as lastPushAt, so listing repos wakes none of them. The push
        // landed whatever this does: a failure costs only a stale lastPushAt.
        await c.client<typeof registry>().namespace.get([ns]).pushed(id, new Date().toISOString())
          .catch((e: Error) => actorLog(c.key).warn("lastPushAt not recorded", { error: e.message }));
      }

      return response;
    } finally {
      // A push that threw, too: what it stored waits in quarantine.
      if (url.pathname.endsWith("/git-receive-pack")) await gcIfNeeded(c);
    }
  },
  actions: {
    info: (c) => action(async () => {
      const r = repoOf(c);

      return {
        key: c.key,
        ...(await r.settings()),
        ...(await r.metrics()),
        refs: Object.fromEntries(await r.refs(call())),
        copiedFrom: await r.copiedFrom(),
        gcAt: c.state.gcAt || null,
        forkChain: c.forkChain,
        sqlite: (await c.db.nativeMetrics?.()) ?? null,
      };
    }),
    commit: (c, input: CommitInput) => action(async () => {
      const result = await repoOf(c).commit(commitInput(input), call());

      // Sent only after the commit is durable, so a listener never sees a change a rollback undid.
      announce(c, [result.moved]);
      await gcIfNeeded(c);

      return result;
    }),
    updateRefs: (c, moves: RefMove[]) => action(async () => {
      const result = await repoOf(c).updateRefs(refMoves(moves), call());

      announce(c, result.moved);
      await gcIfNeeded(c);

      return result;
    }),
    read: (c, ref: string, path: string) => action(() => repoOf(c).read(ref, path, call())),
    stat: (c, ref: string, path: string) => action(() => repoOf(c).stat(ref, path, call())),
    list: (c, ref: string, path?: string) => action(() => repoOf(c).list(ref, path ?? "", call())),
    log: (c, ref: string, opts?: { limit?: number; offset?: number }) => action(() => repoOf(c).log(ref, opts ?? {}, call())),
    diff: (c, from: string, to: string) => action(() => repoOf(c).diff(from, to, call())),
    readCommit: (c, oid: string) => action(() => repoOf(c).readCommit(oid, call())),
    readTree: (c, oid: string) => action(() => repoOf(c).readTree(oid, call())),
    readBlob: (c, oid: string) => action(() => repoOf(c).readBlob(oid, call())),
    /** Deletes objects no ref reaches; runs on a schedule after a write that may have left some. */
    gc: (c) => action(async () => {
      c.state.gcAt = 0;

      const result = await repoOf(c).gc();

      if ("deferred" in result) await scheduleGc(c, GC_RETRY_MS);

      return result;
    }),
    /** A new fork's last write: its policy, with the runner's fence (Repository.seal); a gc soon for what it set aside. */
    seal: (c, policy: ForkPolicy) => action(async () => {
      await applyForkPolicy(repoOf(c), forkPolicy(policy));
      await gcIfNeeded(c, GC_SOON_MS);
    }),
    /**
     * Makes this new repository a copy of `source` (an incarnation id), for a fork Rivet refuses (too deep), then
     * applies the fork's policy. Returns done=false when it stopped to stay inside the action
     * timeout; call it again to go on. Every page carries the runner's fence.
     */
    copyFrom: (c, source: string, input: ForkPolicy) => action(async () => {
      const policy = forkPolicy(input);
      const r = repoOf(c);
      const [ns = ""] = c.key;
      const src = c.client<typeof registry>().repo.get([ns, source]);
      const started = Date.now();

      const page = async (cursor: Cursor) => {
        const res = await src.fetch(`/export?cursor=${encodeURIComponent(cursor)}`);

        if (!res.ok) throw new Error(`copy from ${source}: ${res.status} ${await res.text()}`);

        return Buffer.from(await res.arrayBuffer());
      };

      for (let cursor = await r.copyFrom(source, policy.fence); cursor !== null; cursor = await r.importPage(await page(cursor), policy.fence, call())) {
        if (Date.now() - started > COPY_SLICE_MS) return { done: false };
      }

      await applyForkPolicy(r, policy);
      await gcIfNeeded(c, GC_SOON_MS);

      return { done: true };
    }),
    /** Test runs only (GROVE_TEST_HOOKS=1): this repo's next push pauses after its first object batch. */
    armPause: (c) => action(async () => {
      if (!testHooksOn) throw new Error("test hooks are off");

      c.vars.pauseArmed = true;

      return true;
    }),
    destroy: (c) => {
      c.destroy();

      return true;
    },
  },
});
