import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type Admission, ConflictError, LimitError, type Limits, type RefChange, Repository, STREAM_IDLE_MS } from "grove-store";
import { type Access, gitHttp } from "grove-git";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { runStoreAction } from "./errors.js";
import { actorLog } from "./log.js";
import { RIVET_MAX_FORK_DEPTH, forkActor } from "./overload.js";
import { pumped } from "./pumped.js";
import { checkPageCache } from "./sqlite-settings.js";
import { type StoreCtx, storeActions } from "./store-actions.js";
import { GC_SOON_MS, gcIfNeeded } from "./upkeep.js";
import { type WireCommit, decodeWireCommit } from "./wire-commit.js";
import { exportPlan, held, readManyPlan, readPlan } from "./workspace-requests.js";

const WORKSPACE_ACTION_TIMEOUT_MS = 10 * 60_000;
const READ_TOKEN_BYTES = 32;

interface ReadToken {
  key: string;
  token: string;
}

interface WorkspaceState {
  gcAt: number;
  gcDeferrals: number;
  readToken: ReadToken | null;
}

const FRESH_STATE: WorkspaceState = { gcAt: 0, gcDeferrals: 0, readToken: null };

interface WorkspaceCtx extends StoreCtx {
  vars: StoreCtx["vars"] & { savingReadToken?: Promise<string> };
  state: { gcAt: number; gcDeferrals?: number; readToken?: ReadToken | null };
  saveState(opts: { immediate: boolean }): Promise<void>;
}

export interface WorkspaceActors {
  get(key: string[]): { resolve(): Promise<string> };
  fork(actorId: string, opts: { key: string[] }): Promise<object>;
}

export async function forkWorkspace(workspaces: WorkspaceActors, from: string, to: string): Promise<void> {
  const source = await workspaces.get([from]).resolve();
  const forked = await forkActor(() => workspaces.fork(source, { key: [to] }));

  if (forked === "too-deep") throw new LimitError(`workspace ${from} is ${RIVET_MAX_FORK_DEPTH} forks deep, Rivet's fork depth: it can't be forked`);

  if (forked === "taken") throw new ConflictError(`workspace ${to}`, null, await workspaces.get([to]).resolve().catch(() => null));
}

export const workspaceRemote = (publicUrl: string, name: string) => `${publicUrl}/_workspace/${encodeURIComponent(name)}.git`;

async function readTokenOf(c: WorkspaceCtx): Promise<string> {
  if (c.vars.savingReadToken) return c.vars.savingReadToken;

  const key = JSON.stringify(c.key);
  const kept = c.state.readToken;

  if (kept?.key === key) return kept.token;

  const token = randomBytes(READ_TOKEN_BYTES).toString("base64url");

  c.state.readToken = { key, token };

  try {
    c.vars.savingReadToken = c.saveState({ immediate: true }).then(() => token);

    return await c.vars.savingReadToken;
  } catch (error) {
    c.state.readToken = kept ?? null;
    throw error;
  } finally {
    delete c.vars.savingReadToken;
  }
}

const digest = (token: string) => createHash("sha256").update(token).digest();

const READ_ONLY: Access = { read: true, write: false };
const NO_ACCESS: Access = { read: false, write: false };

async function gitAccess(c: WorkspaceCtx, offered: string | null): Promise<Access> {
  const token = await readTokenOf(c);

  return offered !== null && timingSafeEqual(digest(offered), digest(token)) ? READ_ONLY : NO_ACCESS;
}

type Route = "git" | "read" | "read-many" | "export";

const ROUTES = new Map<string, { method: string; route: Route }>([
  ["/info/refs", { method: "GET", route: "git" }],
  ["/git-upload-pack", { method: "POST", route: "git" }],
  ["/read", { method: "GET", route: "read" }],
  ["/read-many", { method: "POST", route: "read-many" }],
  ["/export", { method: "GET", route: "export" }],
]);

const RIVETKIT_REQUEST_PREFIX = "/request/";

const routePath = (pathname: string) => (pathname.startsWith(RIVETKIT_REQUEST_PREFIX) ? pathname.slice(RIVETKIT_REQUEST_PREFIX.length - 1) : pathname);

async function workspaceRequest(c: WorkspaceCtx, repo: Repository, admission: Admission, limits: Limits, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const until = { signal: req.signal, idleMs: STREAM_IDLE_MS };
  const known = ROUTES.get(routePath(url.pathname));

  if (known === undefined) return new Response("not found\n", { status: 404 });

  if (req.method !== known.method) return new Response("method not allowed\n", { status: 405, headers: { allow: known.method } });

  const ref = url.searchParams.get("ref") ?? "";

  switch (known.route) {
    case "git":
      return (await gitHttp(repo, req, await gitAccess(c, req.headers.get("x-grove-token")))).response;
    case "read":
      return held(admission, until, () => readPlan(repo, ref, url.searchParams.get("path") ?? ""));
    case "read-many":
      return held(admission, until, async () => readManyPlan(repo, ref, req, admission));
    case "export":
      return held(admission, until, async () => exportPlan(repo, ref, url.searchParams.get("dir") ?? "", limits));
  }
}

export function workspaceActor(admission: Admission, limits: Limits) {
  const store = storeActions<WorkspaceCtx, WireCommit>({
    admission, limits, logOf: (c) => actorLog(["workspace", ...c.key]), run: runStoreAction, commitInput: decodeWireCommit, refMoves: (moves) => moves,
  });

  const { repoOf } = store;

  const branchMoved = (c: WorkspaceCtx, move: (repo: Repository) => Promise<RefChange>) => store.announced(c, move, (moved) => [moved]);

  return actor({
    options: { actionTimeout: WORKSPACE_ACTION_TIMEOUT_MS },
    state: FRESH_STATE,
    createVars: (): StoreCtx["vars"] => ({ repo: null }),
    db: db({ onMigrate: (d) => new Repository(d).migrate() }),
    onCreate: (c) => new Repository(c.db).init({ defaultBranch: "main", readOnly: false }),
    onWake: async (c) => {
      checkPageCache((await c.db.nativeMetrics?.()) ?? null, actorLog(["workspace", ...c.key]));
      await gcIfNeeded(c, repoOf(c), GC_SOON_MS);
    },
    onRequest: async (c, req): Promise<Response> => pumped(await workspaceRequest(c, repoOf(c), admission, limits, req)),
    actions: {
      commit: store.commit,
      list: store.list,
      stat: store.stat,
      filePaths: (c, ref: string, dir?: string) => store.runCarried(() => repoOf(c).filePaths(ref, dir ?? "")),
      log: store.log,
      diff: store.diff,
      readCommit: store.readCommit,
      branches: store.branches,
      createBranch: (c, name: string, at: string) => branchMoved(c, (repo) => repo.createBranch(name, at)),
      moveBranch: (c, name: string, move: { expect: string; to: string }) => branchMoved(c, (repo) => repo.moveBranch(name, move)),
      deleteBranch: (c, name: string, expect: string) => branchMoved(c, (repo) => repo.deleteBranch(name, expect)),
      rewind: store.rewind,
      gc: store.gc,
      readToken: (c) => readTokenOf(c),
    },
  });
}
