// One repository = one Rivet actor: a grove-store Repository on the actor's SQLite. Git's smart
// HTTP is served from onRequest; the file API, Cloudflare's reads, refs and upkeep are actions;
// every ref change is broadcast as `branchMoved`.
import {
  type FileArgs, LIMITS, type ForkPolicy, type LogOpts, applyForkPolicy, checkHash, commitInput, fileArgs, forkPolicy, logOpts, readBlob, readCommit,
  readFile, readLog, readTree, refMoves,
} from "grove-artifacts";
import {
  type Access, Admission, BusyError, type CommitInput, LimitError, type RefMove, Repository, type Sql, gitHttp, worstCase,
} from "grove-store";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { action } from "./errors.js";
import { actorLog } from "./log.js";
import type { Registry } from "./registry.js";
import { checkPageCache } from "./sqlite-settings.js";
import { pauseHooks, testHooksOn } from "./test-hooks.js";
import { GC_SOON_MS, type UpkeepCtx, announce, gcIfNeeded, runGc } from "./upkeep.js";

export interface RepoInput {
  defaultBranch: string;
  readOnly: boolean;
  inheritedDefault?: boolean;
}

interface Vars {
  repo: Repository | null;
  pauseArmed: boolean;
}

/** The part of the actor's context the helpers below use (inferring it from `repo` is circular). */
export interface RepoCtx extends UpkeepCtx {
  db: Sql;
  vars: Vars;
  key: string[];
}

export interface RepoRequestClient {
  repo: {
    get(key: string[]): { fetch(input: string, init?: RequestInit): Promise<Response> };
  };
  namespace: {
    get(key: string[]): {
      checkToken(id: string, token: string): Promise<Access | null>;
      pushed(id: string, at: string): Promise<void>;
    };
  };
}

/** This actor's Repository: one for the actor's life, since its lock keeps gc apart from every request. */
function repoOf(c: RepoCtx, admission: Admission): Repository {
  if (!c.vars.repo) {
    const log = actorLog(c.key);

    c.vars.repo = new Repository(c.db, { log, limits: LIMITS, hooks: pauseHooks(c.vars, log), admission });
  }

  return c.vars.repo;
}

const REPO_ACTION_TIMEOUT_MS = 10 * 60_000;
const ERROR_TEXT_LIMIT = 300;

function extractBearerOrBasicToken(req: Request): string | null {
  const header = req.headers.get("x-grove-authorization") ?? "";

  if (header.startsWith("Bearer ")) return header.slice(7);

  if (!header.startsWith("Basic ")) return null;

  const decoded = Buffer.from(header.slice(6), "base64").toString();

  return decoded.slice(decoded.indexOf(":") + 1);
}

const NO_ACCESS: Access = { read: false, write: false };

async function handleBundleRequest(repo: Repository): Promise<Response> {
  try {
    return new Response(asyncGeneratorToReadableStream(await repo.bundle()));
  } catch (e) {
    if (e instanceof BusyError) return new Response(e.message, { status: 503 });

    throw e;
  }
}

interface CloneAdmissions {
  admission: Admission;
  cloneGate: Admission;
  pushBytes: number;
  cloneBytes: number;
}

async function handleCloneRequest(
  repo: Repository,
  ns: string,
  from: string,
  client: RepoRequestClient,
  admissions: CloneAdmissions,
): Promise<Response> {
  const { admission, cloneGate, pushBytes, cloneBytes } = admissions;
  const deadline = Date.now() + admission.cloneWaitMs;
  const releaseGate = await cloneGate.enter(cloneBytes, admission.cloneWaitMs);

  if (releaseGate === null) return new Response("server busy, try again", { status: 503 });

  try {
    const releasePush = await admission.enter(pushBytes, Math.max(0, deadline - Date.now()));

    if (releasePush === null) return new Response("server busy, try again", { status: 503 });

    try {
      const res = await client.repo.get([ns, from]).fetch("/bundle");

      if (res.status === 503) return new Response(await res.text(), { status: 503 });

      if (!res.ok || !res.body) throw new Error(`bundle of ${from}: ${res.status} ${(await res.text()).slice(0, ERROR_TEXT_LIMIT)}`);

      try {
        // Reading it stops at the cap, which cancels the source's stream and frees its share.
        await repo.unbundle(res.body, releasePush);
      } catch (e) {
        if (e instanceof LimitError) return new Response(e.message, { status: 413 });

        throw e;
      } finally {
        await res.body.cancel().catch(() => undefined);
      }

      return new Response(null, { status: 204 });
    } finally {
      releasePush();
    }
  } finally {
    releaseGate();
  }
}

async function handleGitHttpRequest(
  c: RepoCtx,
  repo: Repository,
  req: Request,
  pathname: string,
  ns: string,
  id: string,
  client: RepoRequestClient,
): Promise<Response> {
  const token = extractBearerOrBasicToken(req);
  const access = token ? await client.namespace.get([ns]).checkToken(id, token) : null;

  try {
    const { response, push } = await gitHttp(repo, req, access ?? NO_ACCESS);

    if (push?.moved.length) {
      announce(c, push.moved);
      // The namespace shows it as lastPushAt, so listing repos wakes none of them. The push
      // landed whatever this does: a failure costs only a stale lastPushAt.
      await client.namespace.get([ns]).pushed(id, new Date().toISOString())
        .catch((e: Error) => actorLog(c.key).warn("lastPushAt not recorded", { error: e.message }));
    }

    return response;
  } finally {
    // A push that threw, too: what it stored waits in quarantine.
    if (pathname.endsWith("/git-receive-pack")) await gcIfNeeded(c, repo);
  }
}

export function repoRequestHandler(admission: Admission) {
  const fetchBytes = worstCase("fetch", LIMITS);
  const pushBytes = worstCase("push", LIMITS);
  const cloneBytes = fetchBytes + pushBytes;
  const cloneGate = new Admission(Math.max(0, admission.budget - fetchBytes));
  const cloneAdmissions: CloneAdmissions = { admission, cloneGate, pushBytes, cloneBytes };
  const repoFor = (c: RepoCtx) => repoOf(c, admission);

  return async (c: RepoCtx, req: Request, client: RepoRequestClient): Promise<Response> => {
    const url = new URL(req.url);
    const [ns = "", id = ""] = c.key;

    // A fork past Rivet's depth is a clone: the new repo (/clone) pulls the source's bundle
    // (/bundle). Only Rivet's gateway, which takes the engine's token, reaches these paths: the
    // front door forwards git's paths alone.
    if (url.pathname.endsWith("/bundle")) return handleBundleRequest(repoFor(c));

    if (url.pathname.endsWith("/clone")) {
      return handleCloneRequest(repoFor(c), ns, url.searchParams.get("from") ?? "", client, cloneAdmissions);
    }

    return handleGitHttpRequest(c, repoFor(c), req, url.pathname, ns, id, client);
  };
}

export function repoActor(admission: Admission) {
  const repoFor = (c: RepoCtx) => repoOf(c, admission);
  const handleRequest = repoRequestHandler(admission);

  return actor({
    // RivetKit's action timeout (60 s by default) bounds onRequest too. A clone's first read of a
    // source 16 forks deep goes through the fork chain: planning express's pack took 59 s on the
    // VPS. Ten minutes, as the namespace's fork action that waits for it.
    options: { actionTimeout: REPO_ACTION_TIMEOUT_MS },
    state: { gcAt: 0, gcDeferrals: 0 },
    createVars: (): Vars => ({ repo: null, pauseArmed: false }),
    db: db({ onMigrate: (d) => new Repository(d).migrate() }),
    onCreate: (c, input: RepoInput) => new Repository(c.db).init(input),
    // A push or a gc that a crash stopped half-way left objects in quarantine: collected soon, since
    // a ref move meanwhile may reach some of them, which reads by id miss until gc takes them out of quarantine.
    onWake: async (c) => {
      checkPageCache((await c.db.nativeMetrics?.()) ?? null, actorLog(c.key));
      await gcIfNeeded(c, repoFor(c), GC_SOON_MS);
    },
    onRequest: (c, req): Promise<Response> => handleRequest(c, req, c.client<Registry>()),
    actions: {
      info: (c) => action(async () => {
        const r = repoFor(c);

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
        const result = await repoFor(c).commit(commitInput(input));

        // Sent only after the commit is durable, so a listener never sees a change a rollback undid.
        announce(c, [result.moved]);
        await gcIfNeeded(c, repoFor(c));

        return result;
      }),
      updateRefs: (c, moves: RefMove[]) => action(async () => {
        const result = await repoFor(c).updateRefs(refMoves(moves));

        announce(c, result.moved);
        await gcIfNeeded(c, repoFor(c));

        return result;
      }),
      read: (c, ref: string, path: string) => action(() => repoFor(c).read(ref, path)),
      stat: (c, ref: string, path: string) => action(() => repoFor(c).stat(ref, path)),
      list: (c, ref: string, path?: string) => action(() => repoFor(c).list(ref, path ?? "")),
      log: (c, ref: string, opts?: { limit?: number; offset?: number }) => action(() => repoFor(c).log(ref, opts ?? {})),
      diff: (c, from: string, to: string) => action(() => repoFor(c).diff(from, to)),
      readCommit: (c, oid: string) => action(() => repoFor(c).readCommit(oid)),
      readTree: (c, oid: string) => action(() => repoFor(c).readTree(oid)),
      readBlob: (c, oid: string) => action(() => repoFor(c).readBlob(oid)),
      // Cloudflare's reads, in its shapes (grove-artifacts reads.ts). This actor is keyed by its
      // incarnation, so a handle to it never reaches a repo made later under the same name. A
      // Blob doesn't travel: a blob is its bytes, a file its bytes and their content type.
      artifactsLog: (c, opts?: LogOpts) => action(async () => readLog(repoFor(c), logOpts(opts))),
      artifactsReadCommit: (c, hash: string) => action(async () => readCommit(repoFor(c), checkHash(hash))),
      artifactsReadTree: (c, hash: string) => action(async () => readTree(repoFor(c), checkHash(hash))),
      artifactsReadBlob: (c, hash: string) => action(async () => readBlob(repoFor(c), checkHash(hash))),
      artifactsReadFile: (c, args: FileArgs) => action(async () => readFile(repoFor(c), fileArgs(args))),
      /** Deletes objects no ref reaches; runs on a schedule after a write that may have left some. */
      gc: (c) => action(() => runGc(c, repoFor(c))),
      /** A new fork's or clone's last write: its policy (Repository.seal); a gc soon for what a fork holds of its source's dead objects. */
      seal: (c, policy: ForkPolicy) => action(async () => {
        await applyForkPolicy(repoFor(c), forkPolicy(policy));
        await gcIfNeeded(c, repoFor(c), GC_SOON_MS);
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
}

function asyncGeneratorToReadableStream(chunks: AsyncGenerator<Buffer>): ReadableStream<Uint8Array> {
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
