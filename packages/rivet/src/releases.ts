// grove-releases on Rivet: each app's repository is an `app` actor (app.ts) keyed [appId], a remix
// is Rivet's fork of that actor, and the watch follows its `branchMoved` events. Nothing here or in
// app.ts touches grove-artifacts.
import { type Change, type CommitInfo, type CommitInput, ConflictError, LimitError, type RefChange, type RefMove, type RefResult } from "grove-store";
import type { Host, ReleaseRepository, Watch } from "grove-releases";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import { LIMITS, STORE_CODES, STORE_ERRORS, type WireCommit } from "./app.js";
import { retryingOverload } from "./overload.js";
import type { Registry } from "./registry.js";
import type { BranchMoved } from "./upkeep.js";

const ACTIVE_BRANCH = "refs/heads/active";

// Rivet forks an actor 16 deep (a fork of a fork ...); past that it answers fork_too_deep.
const RIVET_MAX_FORK_DEPTH = 16;

// RivetKit gives up a connection to an actor that doesn't exist (and on a few errors it doesn't
// retry): a watch then connects again this much later.
const RECONNECT_RETRY_DELAY_MS = 2000;

// RivetKit 3.1.1 gives up an attempt that hasn't opened after 20 s (actor-conn.ts,
// CONNECT_TIMEOUT_MS) and tries again without a status change or an error: an engine that holds
// the connection, or a host that drops its packets, leaves the status at "connecting". A refused
// or dropped connection says "disconnected" at once. This timer is how `watch` sees the first.
const INITIAL_CONNECT_TIMEOUT_MS = 20_000;

/** What the host uses of the app actor's handle; rivetApps' typed client has it (tsc checks that there). */
interface AppHandle {
  resolve(): Promise<string>;
  connect(): AppConn;
  resolveRef(ref: string): Promise<string | null>;
  appRefs(): Promise<(string | null)[]>;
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

/** A client's `app` actors. */
export interface AppActors {
  get(key: string[]): AppHandle;
  getOrCreate(key: string[]): AppHandle;
  fork(actorId: string, opts: { key: string[] }): Promise<object>;
}

/** The app actors of the grove instance whose engine is at `endpoint` (http://[namespace:token@]host:6420). */
export function rivetApps(endpoint: string): AppActors {
  return createClient<Registry>(endpoint).app;
}

/** An action's call, the store's errors made again from the code they traveled under (app.ts). */
async function unwrapStoreError<T>(pendingAction: Promise<T>): Promise<T> {
  try {
    return await pendingAction;
  } catch (e) {
    if (!RivetError.isRivetError(e)) throw e;

    if (e.code === "conflict") {
      // SAFETY: app.ts sends a conflict's metadata in this shape.
      const meta = e.metadata as { ref: string; expected: string | null; current: string | null };

      throw new ConflictError(meta.ref, meta.expected, meta.current);
    }

    const code = STORE_CODES.find((c) => c === e.code);

    if (code !== undefined && code !== "conflict") throw new STORE_ERRORS[code](e.message);

    throw e;
  }
}

/** A commit with its bytes as base64 (WireCommit). */
function encodeWireCommit(commit: CommitInput): WireCommit {
  const textEntries: [string, string | null][] = [];
  const base64Entries: [string, string][] = [];

  for (const [path, content] of Object.entries(commit.changes)) {
    if (content instanceof Uint8Array) base64Entries.push([path, Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString("base64")]);
    else textEntries.push([path, content]);
  }

  // fromEntries defines each path as a key, `__proto__` too, where assigning it would set the prototype.
  return { ...commit, changes: Object.fromEntries(textEntries), bytes: Object.fromEntries(base64Entries) };
}

/** The app's repository over its actor's actions. */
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

/** Whether the app's actor exists. */
async function actorExists(handle: AppHandle): Promise<boolean> {
  try {
    await handle.resolve();

    return true;
  } catch (e) {
    if (RivetError.isRivetError(e) && /not.found/i.test(e.code)) return false;

    throw e;
  }
}

/** The app's source, releases and active refs as they were together: one read in its actor. */
function readAppRefs(handle: AppHandle): Promise<(string | null)[]> {
  return unwrapStoreError(handle.appRefs());
}

/** Whether the app's refs are `refs`; false if they can't be read. */
async function targetMatchesRefs(handle: AppHandle, expectedRefs: (string | null)[]): Promise<boolean> {
  try {
    return (await readAppRefs(handle)).every((ref, i) => ref === expectedRefs[i]);
  } catch {
    return false;
  }
}

/** Rivet as grove-releases' host: an app actor per app. */
export class RivetHost implements Host {
  readonly maxArtifactBytes = LIMITS.maxFileBytes;
  readonly #apps: AppActors;
  // Apps seen to exist: an app is never deleted, so open() asks Rivet once per app.
  readonly #existingAppIds = new Set<string>();

  constructor(apps: AppActors) {
    this.#apps = apps;
  }

  async open(appId: string, create: boolean): Promise<ReleaseRepository | null> {
    if (create) return actorReleaseRepository(this.#apps.getOrCreate([appId]));

    if (!this.#existingAppIds.has(appId)) {
      if (!(await actorExists(this.#apps.get([appId])))) return null;

      this.#existingAppIds.add(appId);
    }

    return actorReleaseRepository(this.#apps.get([appId]));
  }

  /** Rivet's fork of the app's actor, as namespace.ts calls it. No clone past Rivet's depth: refused. */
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

      // Without a failed try, someone else made `to` since remix looked. After one, `to` is this
      // remix's if it is a copy of `from` as it was read above; else (a publish, a save or another
      // remix made it), or unread, the caller is told. An overload was never seen to leave a child
      // (repros/02-fork-ambiguity.mjs), so this guards the case RivetKit's client warns of.
      const targetHandle = this.#apps.get([to]);

      if (!sawOverload || !(await targetMatchesRefs(targetHandle, sourceRefsSnapshot))) {
        throw new ConflictError(`app ${to}`, null, await targetHandle.resolve().catch(() => null));
      }
    }

    this.#existingAppIds.add(to);
  }
}

/**
 * A watch on the app actor's `branchMoved` events for `active`. Events sent while no connection is
 * open are lost (a broadcast, not a delivery), so every connection that opens calls `changed`, the
 * first included. RivetKit reconnects a dropped connection by itself; where it gives up (no actor
 * for the app yet, an actor destroyed, a refused token) the watch connects again RETRY_MS later,
 * until unsubscribed. `watch` resolves when the first connection opens, or once its first attempt
 * has failed in any way (with RivetKit or the watch still trying): the subscription is not live
 * then, and its first open calls `changed`. An open connection keeps the app's actor awake
 * (docs/design.md, "Releases", says what that costs).
 */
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

          // Before `watch` resolves on the first open: Dynamic Apps' first load waits for the
          // watch before it reads, so this call costs it no second load (docs/design.md).
          changed();
          settleInitialAttempt();
        });
        conn.onStatusChange((status) => {
          if (!isCurrentAttempt(conn) || (status !== "disconnected" && status !== "idle")) return;

          // An attempt failed: RivetKit tries again ("disconnected") or has given up ("idle").
          settleInitialAttempt();

          if (status === "idle") scheduleReconnect(conn);
        });
      };

      openConnection();
    });
  }
}
