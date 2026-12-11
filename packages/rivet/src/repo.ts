import {
  type FileArgs, LIMITS, type ForkPolicy, type LogOpts, applyForkPolicy, checkHash, commitInput, fileArgs, forkPolicy, logOpts, readBlob, readCommit,
  readFile, readLog, readTree, refMoves,
} from "grove-artifacts";
import {
  Admission, BusyError, type CommitInput, ERROR_TEXT_LIMIT, LimitError, type Limits, Repository, type Sql, worstCase,
} from "grove-store";
import { type Access, gitHttp } from "grove-git";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { action } from "./artifacts-errors.js";
import { actorLog } from "./log.js";
import { asyncGeneratorToReadableStream, pumped } from "./pumped.js";
import type { Registry } from "./registry.js";
import { checkPageCache } from "./sqlite-settings.js";
import { carriedBase64, carriedEncoded, storeActions } from "./store-actions.js";
import { pauseHooks, testHooksOn } from "./test-hooks.js";
import { GC_SOON_MS, type UpkeepCtx, announce, gcAfterWrite, gcIfNeeded } from "./upkeep.js";

export interface RepoInput {
  defaultBranch: string;
  readOnly: boolean;
  inheritedDefault?: boolean;
}

interface Vars {
  repo: Repository | null;
  pauseArmed: boolean;
}

export interface RepoCtx extends UpkeepCtx {
  db: Sql;
  vars: Vars;
  key: string[];
  waitUntil(promise: Promise<unknown>): void;
}

export interface RepoRequestClient {
  repo: {
    get(key: string[]): { fetch(input: string, init?: RequestInit): Promise<Response> };
  };
  namespace: {
    get(key: string[]): {
      pushed(id: string, at: string): Promise<void>;
    };
  };
}

const repoStore = (admission: Admission, limits: Limits) => storeActions<RepoCtx, CommitInput>({
  admission, limits, logOf: (c) => actorLog(c.key), hooksOf: (c, log) => pauseHooks(c.vars, log), run: action, commitInput, refMoves,
});

const REPO_ACTION_TIMEOUT_MS = 10 * 60_000;

const GRANTED = new Map<string, Access>([["read", { read: true, write: false }], ["write", { read: true, write: true }]]);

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
  const access = GRANTED.get(req.headers.get("x-grove-access") ?? "") ?? NO_ACCESS;

  try {
    const { response, push } = await gitHttp(repo, req, access);

    if (push?.moved.length) {
      announce(c, push.moved);
      c.waitUntil(client.namespace.get([ns]).pushed(id, new Date().toISOString())
        .catch((e: Error) => actorLog(c.key).warn("lastPushAt not recorded", { error: e.message })));
    }

    return response;
  } finally {
    if (pathname.endsWith("/git-receive-pack")) await gcAfterWrite(c, repo, actorLog(c.key));
  }
}

export function repoRequestHandler(admission: Admission, limits: Limits = LIMITS) {
  const fetchBytes = worstCase("fetch", limits);
  const pushBytes = worstCase("unbundle", limits);
  const cloneBytes = fetchBytes + pushBytes;
  const cloneGate = new Admission(Math.max(0, admission.budget - fetchBytes));
  const cloneAdmissions: CloneAdmissions = { admission, cloneGate, pushBytes, cloneBytes };
  const repoFor = repoStore(admission, limits).repoOf;

  return async (c: RepoCtx, req: Request, client: RepoRequestClient): Promise<Response> => {
    const url = new URL(req.url);
    const [ns = "", id = ""] = c.key;

    if (url.pathname.endsWith("/bundle")) return handleBundleRequest(repoFor(c));

    if (url.pathname.endsWith("/clone")) {
      return handleCloneRequest(repoFor(c), ns, url.searchParams.get("from") ?? "", client, cloneAdmissions);
    }

    return handleGitHttpRequest(c, repoFor(c), req, url.pathname, ns, id, client);
  };
}

export function repoActor(admission: Admission, limits: Limits = LIMITS) {
  const store = repoStore(admission, limits);
  const repoFor = store.repoOf;
  const handleRequest = repoRequestHandler(admission, limits);

  return actor({
    options: { actionTimeout: REPO_ACTION_TIMEOUT_MS },
    state: { gcAt: 0, gcDeferrals: 0 },
    createVars: (): Vars => ({ repo: null, pauseArmed: false }),
    db: db({ onMigrate: (d) => new Repository(d).migrate() }),
    onCreate: (c, input: RepoInput) => new Repository(c.db).init(input),
    onWake: async (c) => {
      checkPageCache((await c.db.nativeMetrics?.()) ?? null, actorLog(c.key));
      await gcIfNeeded(c, repoFor(c), GC_SOON_MS);
    },
    onRequest: async (c, req): Promise<Response> => pumped(await handleRequest(c, req, c.client<Registry>())),
    actions: {
      info: (c) => store.runCarried(async () => {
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
      commit: store.commit,
      updateRefs: store.updateRefs,
      rewind: store.rewind,
      read: (c, ref: string, path: string) => action(() => carriedEncoded(repoFor(c).read(ref, path))),
      stat: store.stat,
      list: store.list,
      log: store.log,
      diff: store.diff,
      readCommit: store.readCommit,
      readTree: (c, oid: string) => store.runCarried(() => repoFor(c).readTree(oid)),
      readBlob: (c, oid: string) => action(() => carriedEncoded(repoFor(c).readBlob(oid))),
      artifactsLog: (c, opts?: LogOpts) => store.runCarried(async () => readLog(repoFor(c), logOpts(opts))),
      artifactsReadCommit: (c, hash: string) => action(async () => readCommit(repoFor(c), checkHash(hash))),
      artifactsReadTree: (c, hash: string) => store.runCarried(async () => readTree(repoFor(c), checkHash(hash))),
      artifactsReadBlob: (c, hash: string) => action(async () => carriedEncoded(readBlob(repoFor(c), checkHash(hash)))),
      artifactsReadFile: (c, args: FileArgs) => action(async () => {
        const file = await readFile(repoFor(c), fileArgs(args));

        return file === null ? null : { bytes: carriedBase64(file.bytes), type: file.type };
      }),
      gc: store.gc,
      seal: (c, policy: ForkPolicy) => action(async () => {
        const repo = repoFor(c);

        await applyForkPolicy(repo, forkPolicy(policy));
        await gcAfterWrite(c, repo, actorLog(c.key), GC_SOON_MS);
      }),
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
