import { type Change, type CommitInfo, type CommitInput, ConflictError, type FileMode, LimitError, type RefChange, type RefMove, type RefResult } from "grove-store";
import { ACTIVE_BRANCH, type Host, type ReleaseRepository, type Watch } from "grove-releases";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import { APP_LIMITS, type AppRefs, type ConflictMetadata, STORE_CODES, STORE_ERRORS, type WireCommit } from "./app.js";
import { retryingOverload } from "./overload.js";
import type { Registry } from "./registry.js";
import type { BranchMoved } from "./upkeep.js";

const RIVET_MAX_FORK_DEPTH = 16;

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

async function unwrapStoreError<T>(pendingAction: Promise<T>): Promise<T> {
  try {
    return await pendingAction;
  } catch (e) {
    if (!RivetError.isRivetError(e)) throw e;

    if (e.code === "conflict") {
      // SAFETY: conflictUserError, which every actor sends a conflict through, gives its metadata this shape.
      const meta = e.metadata as ConflictMetadata;

      throw new ConflictError(meta.ref, meta.expected, meta.current);
    }

    const code = STORE_CODES.find((c) => c === e.code);

    if (code !== undefined && code !== "conflict") throw new STORE_ERRORS[code](e.message);

    throw e;
  }
}

export function encodeWireCommit(commit: CommitInput): WireCommit {
  const textEntries: [string, string | null][] = [];
  const base64Entries: [string, string][] = [];
  const modeEntries: [string, FileMode][] = [];

  const put = (path: string, content: string | Uint8Array | null) => {
    if (content instanceof Uint8Array) base64Entries.push([path, Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString("base64")]);
    else textEntries.push([path, content]);
  };

  for (const [path, change] of Object.entries(commit.changes)) {
    if (change instanceof Uint8Array || !(change instanceof Object)) put(path, change);
    else {
      modeEntries.push([path, change.mode]);
      put(path, change.content);
    }
  }

  return { ...commit, changes: Object.fromEntries(textEntries), bytes: Object.fromEntries(base64Entries), modes: Object.fromEntries(modeEntries) };
}

function actorReleaseRepository(handle: AppHandle): ReleaseRepository {
  return {
    resolve: (ref) => unwrapStoreError(handle.resolveRef(ref)),
    commit: (commit) => unwrapStoreError(handle.commit(encodeWireCommit(commit))),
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
    if (RivetError.isRivetError(e) && /not.found/i.test(e.code)) return false;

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

    try {
      await retryingOverload(async () => {
        try {
          return await this.#apps.fork(sourceActorId, { key: [to] });
        } catch (e) {
          if (RivetError.isRivetError(e) && e.code === "overloaded") sawOverload = true;

          throw e;
        }
      });
    } catch (e) {
      if (!RivetError.isRivetError(e)) throw e;

      if (e.code === "fork_too_deep") throw new LimitError(`${from} is a remix ${RIVET_MAX_FORK_DEPTH} deep, Rivet's fork depth: it can't be remixed (a remix of an app nearer the start can)`);

      if (e.code !== "duplicate_key") throw e;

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
