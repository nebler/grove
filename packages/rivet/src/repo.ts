import {
  type FileArgs, LIMITS, type ForkPolicy, type LogOpts, applyForkPolicy, checkHash, commitInput, fileArgs, forkPolicy, logOpts, readBlob, readCommit,
  readFile, readLog, readTree, refMoves,
} from "grove-artifacts";
import {
  Admission, BusyError, type CommitInput, LimitError, type Limits, type RefMove, Repository, type Sql, worstCase,
} from "grove-store";
import { type Access, gitHttp } from "grove-git";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { action } from "./errors.js";
import { actorLog } from "./log.js";
import type { Registry } from "./registry.js";
import { checkPageCache } from "./sqlite-settings.js";
import { pauseHooks, testHooksOn } from "./test-hooks.js";
import { GC_SOON_MS, type UpkeepCtx, announce, gcAfterWrite, gcIfNeeded, runGc } from "./upkeep.js";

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

function repoOf(c: RepoCtx, admission: Admission, limits: Limits): Repository {
  if (!c.vars.repo) {
    const log = actorLog(c.key);

    c.vars.repo = new Repository(c.db, { log, limits, hooks: pauseHooks(c.vars, log), admission });
  }

  return c.vars.repo;
}

const REPO_ACTION_TIMEOUT_MS = 10 * 60_000;
const ERROR_TEXT_LIMIT = 300;

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

async function encoded(read: Promise<Uint8Array | null>): Promise<string | null> {
  const bytes = await read;

  return bytes && base64(bytes);
}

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
      await client.namespace.get([ns]).pushed(id, new Date().toISOString())
        .catch((e: Error) => actorLog(c.key).warn("lastPushAt not recorded", { error: e.message }));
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
  const repoFor = (c: RepoCtx) => repoOf(c, admission, limits);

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
  const repoFor = (c: RepoCtx) => repoOf(c, admission, limits);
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
        const repo = repoFor(c);

        try {
          const result = await repo.commit(commitInput(input));

          announce(c, [result.moved]);

          return result;
        } finally {
          await gcAfterWrite(c, repo, actorLog(c.key));
        }
      }),
      updateRefs: (c, moves: RefMove[]) => action(async () => {
        const repo = repoFor(c);
        const result = await repo.updateRefs(refMoves(moves));

        announce(c, result.moved);
        await gcAfterWrite(c, repo, actorLog(c.key));

        return result;
      }),
      rewind: (c, name: string, move: { expect: string; to: string; keepAs: string }) => action(async () => {
        const repo = repoFor(c);
        const rewound = await repo.rewind(name, move);

        announce(c, [rewound.kept, rewound.moved]);
        await gcAfterWrite(c, repo, actorLog(c.key));

        return rewound;
      }),
      read: (c, ref: string, path: string) => action(() => encoded(repoFor(c).read(ref, path))),
      stat: (c, ref: string, path: string) => action(() => repoFor(c).stat(ref, path)),
      list: (c, ref: string, path?: string) => action(() => repoFor(c).list(ref, path ?? "")),
      log: (c, ref: string, opts?: { limit?: number; offset?: number }) => action(() => repoFor(c).log(ref, opts ?? {})),
      diff: (c, from: string, to: string) => action(() => repoFor(c).diff(from, to)),
      readCommit: (c, oid: string) => action(() => repoFor(c).readCommit(oid)),
      readTree: (c, oid: string) => action(() => repoFor(c).readTree(oid)),
      readBlob: (c, oid: string) => action(() => encoded(repoFor(c).readBlob(oid))),
      artifactsLog: (c, opts?: LogOpts) => action(async () => readLog(repoFor(c), logOpts(opts))),
      artifactsReadCommit: (c, hash: string) => action(async () => readCommit(repoFor(c), checkHash(hash))),
      artifactsReadTree: (c, hash: string) => action(async () => readTree(repoFor(c), checkHash(hash))),
      artifactsReadBlob: (c, hash: string) => action(async () => encoded(readBlob(repoFor(c), checkHash(hash)))),
      artifactsReadFile: (c, args: FileArgs) => action(async () => {
        const file = await readFile(repoFor(c), fileArgs(args));

        return file === null ? null : { bytes: base64(file.bytes), type: file.type };
      }),
      gc: (c) => action(() => runGc(c, repoFor(c))),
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

export function asyncGeneratorToReadableStream(chunks: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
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
