// One repository = one Rivet actor: a grove-store Repository on the actor's SQLite. Git's smart
// HTTP is served from onRequest; the file API, Cloudflare's reads, refs and upkeep are actions;
// every ref change is broadcast as `branchMoved`.
import {
  type FileArgs, LIMITS, type ForkPolicy, type LogOpts, applyForkPolicy, checkHash, commitInput, fileArgs, forkPolicy, logOpts, readBlob, readCommit,
  readFile, readLog, readTree, refMoves,
} from "grove-artifacts";
import {
  type Access, type CommitInput, LimitError, type RefChange, type RefMove, Repository, type Sql, gitHttp,
} from "grove-store";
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

// A fork may hold its source's dead objects, a crash may leave objects in quarantine: collected
// soon after.
const GC_SOON_MS = 1000;

// A gc that waited too long for the requests under way (Repository.gc) tries again this soon.
const GC_RETRY_MS = 60_000;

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

export const repo = actor({
  // RivetKit's action timeout (60 s by default) bounds onRequest too. A clone's first read of a
  // source 16 forks deep goes through the fork chain: planning express's pack took 59 s on the
  // VPS. Ten minutes, as the namespace's fork action that waits for it.
  options: { actionTimeout: 10 * 60_000 },
  state: { gcAt: 0 },
  createVars: (): Vars => ({ repo: null, pauseArmed: false }),
  db: db({ onMigrate: (d) => new Repository(d).migrate() }),
  onCreate: (c, input: RepoInput) => new Repository(c.db).init(input),
  // A push or a gc that a crash stopped half-way left objects in quarantine: collected soon, since
  // a ref move meanwhile may reach some of them, which reads by id miss until gc takes them out of quarantine.
  onWake: async (c) => {
    checkPageCache((await c.db.nativeMetrics?.()) ?? null, actorLog(c.key));
    await gcIfNeeded(c, GC_SOON_MS);
  },
  onRequest: async (c, req) => {
    const url = new URL(req.url);

    const [ns = "", id = ""] = c.key;

    // A fork past Rivet's depth is a clone: the new repo (/clone) pulls the source's bundle
    // (/bundle). Only Rivet's gateway, which takes the engine's token, reaches these paths: the
    // front door forwards git's paths alone.
    if (url.pathname.endsWith("/bundle")) return new Response(streamOf(await repoOf(c).bundle()));

    if (url.pathname.endsWith("/clone")) {
      const from = url.searchParams.get("from") ?? "";
      const res = await c.client<typeof registry>().repo.get([ns, from]).fetch("/bundle");

      if (!res.ok || !res.body) throw new Error(`bundle of ${from}: ${res.status} ${(await res.text()).slice(0, 300)}`);

      try {
        // Reading it stops at the cap, which cancels the source's stream and frees its share.
        await repoOf(c).unbundle(res.body);
      } catch (e) {
        if (e instanceof LimitError) return new Response(e.message, { status: 413 });

        throw e;
      }

      return new Response(null, { status: 204 });
    }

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
        refs: Object.fromEntries(await r.refs()),
        gcAt: c.state.gcAt || null,
        forkChain: c.forkChain,
        sqlite: (await c.db.nativeMetrics?.()) ?? null,
      };
    }),
    commit: (c, input: CommitInput) => action(async () => {
      const result = await repoOf(c).commit(commitInput(input));

      // Sent only after the commit is durable, so a listener never sees a change a rollback undid.
      announce(c, [result.moved]);
      await gcIfNeeded(c);

      return result;
    }),
    updateRefs: (c, moves: RefMove[]) => action(async () => {
      const result = await repoOf(c).updateRefs(refMoves(moves));

      announce(c, result.moved);
      await gcIfNeeded(c);

      return result;
    }),
    read: (c, ref: string, path: string) => action(() => repoOf(c).read(ref, path)),
    stat: (c, ref: string, path: string) => action(() => repoOf(c).stat(ref, path)),
    list: (c, ref: string, path?: string) => action(() => repoOf(c).list(ref, path ?? "")),
    log: (c, ref: string, opts?: { limit?: number; offset?: number }) => action(() => repoOf(c).log(ref, opts ?? {})),
    diff: (c, from: string, to: string) => action(() => repoOf(c).diff(from, to)),
    readCommit: (c, oid: string) => action(() => repoOf(c).readCommit(oid)),
    readTree: (c, oid: string) => action(() => repoOf(c).readTree(oid)),
    readBlob: (c, oid: string) => action(() => repoOf(c).readBlob(oid)),
    // Cloudflare's reads, in its shapes (grove-artifacts reads.ts). This actor is keyed by its
    // incarnation, so a handle to it never reaches a repo made later under the same name. A
    // Blob doesn't travel: a blob is its bytes, a file its bytes and their content type.
    artifactsLog: (c, opts?: LogOpts) => action(async () => readLog(repoOf(c), logOpts(opts))),
    artifactsReadCommit: (c, hash: string) => action(async () => readCommit(repoOf(c), checkHash(hash))),
    artifactsReadTree: (c, hash: string) => action(async () => readTree(repoOf(c), checkHash(hash))),
    artifactsReadBlob: (c, hash: string) => action(async () => readBlob(repoOf(c), checkHash(hash))),
    artifactsReadFile: (c, args: FileArgs) => action(async () => readFile(repoOf(c), fileArgs(args))),
    /** Deletes objects no ref reaches; runs on a schedule after a write that may have left some. */
    gc: (c) => action(async () => {
      c.state.gcAt = 0;

      const result = await repoOf(c).gc();

      if ("deferred" in result) await scheduleGc(c, GC_RETRY_MS);

      return result;
    }),
    /** A new fork's or clone's last write: its policy (Repository.seal); a gc soon for what a fork holds of its source's dead objects. */
    seal: (c, policy: ForkPolicy) => action(async () => {
      await applyForkPolicy(repoOf(c), forkPolicy(policy));
      await gcIfNeeded(c, GC_SOON_MS);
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

function streamOf(chunks: AsyncGenerator<Buffer>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const { value, done } = await chunks.next();

      if (done) ctl.close();
      else ctl.enqueue(value);
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}
