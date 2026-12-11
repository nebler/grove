import { type Change, type CommitInfo, ConflictError, LimitError, type RefChange, type RefMove, type RefResult } from "grove-store";
import { ACTIVE_BRANCH, type Host, type ReleaseRepository, type Watch } from "grove-releases";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import type { AppRefs } from "./app.js";
import { isActorNotFound, unwrapStoreError } from "./errors.js";
import { APP_LIMITS } from "./limits.js";
import { RIVET_MAX_FORK_DEPTH, forkActor } from "./overload.js";
import type { Registry } from "./registry.js";
import type { BranchMoved } from "./upkeep.js";
import { type WireCommit, encodeWireCommit, sendableCommit } from "./wire-commit.js";

const RECONNECT_RETRY_DELAY_MS = 2000;

const INITIAL_CONNECT_TIMEOUT_MS = 20_000;

interface AppHandle {
  resolve(): Promise<string>;
  connect(): AppConn;
  resolveRef(ref: string): Promise<string | null>;
  appRefs(): Promise<AppRefs>;
  commit(input: WireCommit): Promise<{ commit: string; moved: RefChange }>;
  updateRefs(moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }>;
  read(ref: string, path: string): Promise<string | null>;
  inHistory(branch: string, oid: string): Promise<boolean>;
  files(commit: string): Promise<string[]>;
  log(ref: string, opts: { limit?: number; offset?: number }): Promise<CommitInfo[]>;
  diff(from: string, to: string): Promise<Change[]>;
}

interface AppConn {
  on(event: "branchMoved", callback: (event: BranchMoved) => void): () => void;
  onOpen(callback: () => void): () => void;
  onStatusChange(callback: (status: "idle" | "connecting" | "connected" | "disconnected") => void): () => void;
  dispose(): Promise<void>;
}

export interface AppActors {
  get(key: string[]): AppHandle;
  getOrCreate(key: string[]): AppHandle;
  fork(actorId: string, opts: { key: string[] }): Promise<object>;
}

export function rivetApps(endpoint: string): AppActors {
  return createClient<Registry>(endpoint).app;
}

function actorReleaseRepository(handle: AppHandle): ReleaseRepository {
  return {
    resolve: (ref) => unwrapStoreError(handle.resolveRef(ref)),
    commit: async (commit) => unwrapStoreError(handle.commit(sendableCommit(encodeWireCommit(commit)))),
    updateRefs: (moves) => unwrapStoreError(handle.updateRefs(moves)),
    read: async (ref, path) => {
      const base64 = await unwrapStoreError(handle.read(ref, path));

      return base64 === null ? null : Buffer.from(base64, "base64");
    },
    log: (ref, opts) => unwrapStoreError(handle.log(ref, opts ?? {})),
    diff: (from, to) => unwrapStoreError(handle.diff(from, to)),
    inHistory: (branch, oid) => unwrapStoreError(handle.inHistory(branch, oid)),
    files: (commit) => unwrapStoreError(handle.files(commit)),
  };
}

async function actorExists(handle: AppHandle): Promise<boolean> {
  try {
    await handle.resolve();

    return true;
  } catch (e) {
    if (e instanceof Error && isActorNotFound(e)) return false;

    throw e;
  }
}

function readAppRefs(handle: AppHandle): Promise<AppRefs> {
  return unwrapStoreError(handle.appRefs());
}

async function targetMatchesRefs(handle: AppHandle, expected: AppRefs): Promise<boolean> {
  try {
    const found = await readAppRefs(handle);

    return found.source === expected.source && found.releases === expected.releases && found.active === expected.active;
  } catch {
    return false;
  }
}

export class RivetHost implements Host {
  readonly maxArtifactBytes = APP_LIMITS.maxFileBytes;
  readonly #apps: AppActors;
  readonly #existingAppIds = new Set<string>();

  constructor(apps: AppActors) {
    this.#apps = apps;
  }

  async create(appId: string): Promise<ReleaseRepository> {
    return actorReleaseRepository(this.#apps.getOrCreate([appId]));
  }

  async open(appId: string): Promise<ReleaseRepository | null> {
    if (!this.#existingAppIds.has(appId)) {
      if (!(await actorExists(this.#apps.get([appId])))) return null;

      this.#existingAppIds.add(appId);
    }

    return actorReleaseRepository(this.#apps.get([appId]));
  }

  async fork(from: string, to: string): Promise<void> {
    const sourceHandle = this.#apps.get([from]);
    const [sourceActorId, sourceRefsSnapshot] = await Promise.all([sourceHandle.resolve(), readAppRefs(sourceHandle)]);
    let sawOverload = false;

    const forked = await forkActor(async () => {
      try {
        return await this.#apps.fork(sourceActorId, { key: [to] });
      } catch (e) {
        if (RivetError.isRivetError(e) && e.code === "overloaded") sawOverload = true;

        throw e;
      }
    });

    if (forked === "too-deep") throw new LimitError(`${from} is a remix ${RIVET_MAX_FORK_DEPTH} deep, Rivet's fork depth: it can't be remixed (a remix of an app nearer the start can)`);

    if (forked === "taken") {
      const targetHandle = this.#apps.get([to]);

      if (!sawOverload || !(await targetMatchesRefs(targetHandle, sourceRefsSnapshot))) {
        throw new ConflictError(`app ${to}`, null, await targetHandle.resolve().catch(() => null));
      }
    }

    this.#existingAppIds.add(to);
  }
}

export class RivetWatch implements Watch {
  readonly #apps: AppActors;

  constructor(apps: AppActors) {
    this.#apps = apps;
  }

  watch(appId: string, changed: () => void): Promise<() => void> {
    const handle = this.#apps.get([appId]);
    let activeConn: AppConn | null = null;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let unsubscribed = false;

    const unsubscribe = () => {
      unsubscribed = true;
      clearTimeout(reconnectTimer);
      void activeConn?.dispose();
      activeConn = null;
    };

    const isCurrentAttempt = (conn: AppConn) => !unsubscribed && activeConn === conn;

    return new Promise((resolve) => {
      const initialConnectTimer = setTimeout(() => resolve(unsubscribe), INITIAL_CONNECT_TIMEOUT_MS);

      const settleInitialAttempt = () => {
        clearTimeout(initialConnectTimer);
        resolve(unsubscribe);
      };

      const scheduleReconnect = (failedConn: AppConn) => {
        void failedConn.dispose();
        activeConn = null;
        reconnectTimer = setTimeout(openConnection, RECONNECT_RETRY_DELAY_MS);
      };

      const openConnection = () => {
        if (unsubscribed) return;

        const conn = handle.connect();

        activeConn = conn;
        conn.on("branchMoved", (event) => {
          if (isCurrentAttempt(conn) && event.branch === ACTIVE_BRANCH) changed();
        });
        conn.onOpen(() => {
          if (!isCurrentAttempt(conn)) return;

          changed();
          settleInitialAttempt();
        });
        conn.onStatusChange((status) => {
          if (!isCurrentAttempt(conn) || (status !== "disconnected" && status !== "idle")) return;

          settleInitialAttempt();

          if (status === "idle") scheduleReconnect(conn);
        });
      };

      openConnection();
    });
  }
}
