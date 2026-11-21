// grove-releases on Rivet: each app's repository is an `app` actor (app.ts) keyed [appId], a remix
// is Rivet's fork of that actor, and the watch follows its `branchMoved` events. Nothing here or in
// app.ts touches grove-artifacts.
import { type Change, type CommitInfo, type CommitInput, ConflictError, LimitError, type RefChange, type RefMove, type RefResult } from "grove-store";
import type { Host, ReleaseRepository, Watch } from "grove-releases";
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import { LIMITS, STORE_CODES, STORE_ERRORS, type WireCommit } from "./app.js";
import { retryingOverload } from "./overload.js";
import type { registry } from "./registry.js";
import type { BranchMoved } from "./upkeep.js";

const ACTIVE = "refs/heads/active";

// Rivet forks an actor 16 deep (a fork of a fork ...); past that it answers fork_too_deep.
const FORK_DEPTH = 16;

// RivetKit gives up a connection to an actor that doesn't exist (and on a few errors it doesn't
// retry): a watch then connects again this much later.
const RETRY_MS = 2000;

// RivetKit 3.1.1 gives up an attempt that hasn't opened after 20 s (actor-conn.ts,
// CONNECT_TIMEOUT_MS) and tries again without a status change or an error: an engine that holds
// the connection, or a host that drops its packets, leaves the status at "connecting". A refused
// or dropped connection says "disconnected" at once. This timer is how `watch` sees the first.
const FIRST_TRY_MS = 20_000;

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
  return createClient<typeof registry>(endpoint).app;
}

/** An action's call, the store's errors made again from the code they traveled under (app.ts). */
async function call<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (!RivetError.isRivetError(e)) throw e;

    if (e.code === "conflict") {
      // SAFETY: app.ts sends a conflict's metadata in this shape.
      const m = e.metadata as { ref: string; expected: string | null; current: string | null };

      throw new ConflictError(m.ref, m.expected, m.current);
    }

    const code = STORE_CODES.find((c) => c === e.code);

    if (code !== undefined && code !== "conflict") throw new STORE_ERRORS[code](e.message);

    throw e;
  }
}

/** A commit with its bytes as base64 (WireCommit). */
function wire(c: CommitInput): WireCommit {
  const text: [string, string | null][] = [];
  const bytes: [string, string][] = [];

  for (const [path, content] of Object.entries(c.changes)) {
    if (content instanceof Uint8Array) bytes.push([path, Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString("base64")]);
    else text.push([path, content]);
  }

  // fromEntries defines each path as a key, `__proto__` too, where assigning it would set the prototype.
  return { ...c, changes: Object.fromEntries(text), bytes: Object.fromEntries(bytes) };
}

/** The app's repository over its actor's actions. */
function repository(h: AppHandle): ReleaseRepository {
  return {
    resolve: (ref) => call(h.resolveRef(ref)),
    commit: (c) => call(h.commit(wire(c))),
    updateRefs: (moves) => call(h.updateRefs(moves)),
    read: async (ref, path) => {
      const data = await call(h.read(ref, path));

      return data === null ? null : Buffer.from(data, "base64");
    },
    log: (ref, opts) => call(h.log(ref, opts ?? {})),
    diff: (from, to) => call(h.diff(from, to)),
    inHistory: (branch, oid) => call(h.inHistory(branch, oid)),
    files: (commit) => call(h.files(commit)),
  };
}

/** Whether the app's actor exists. */
async function exists(h: AppHandle): Promise<boolean> {
  try {
    await h.resolve();

    return true;
  } catch (e) {
    if (RivetError.isRivetError(e) && /not.found/i.test(e.code)) return false;

    throw e;
  }
}

/** The app's source, releases and active refs as they were together: one read in its actor. */
function refsOf(h: AppHandle): Promise<(string | null)[]> {
  return call(h.appRefs());
}

/** Whether the app's refs are `refs`; false if they can't be read. */
async function hasRefs(h: AppHandle, refs: (string | null)[]): Promise<boolean> {
  try {
    return (await refsOf(h)).every((ref, i) => ref === refs[i]);
  } catch {
    return false;
  }
}

/** Rivet as grove-releases' host: an app actor per app. */
export class RivetHost implements Host {
  readonly maxArtifactBytes = LIMITS.maxFileBytes;
  readonly #apps: AppActors;
  // Apps seen to exist: an app is never deleted, so open() asks Rivet once per app.
  readonly #known = new Set<string>();

  constructor(apps: AppActors) {
    this.#apps = apps;
  }

  async open(appId: string, create: boolean): Promise<ReleaseRepository | null> {
    if (create) return repository(this.#apps.getOrCreate([appId]));

    if (!this.#known.has(appId)) {
      if (!(await exists(this.#apps.get([appId])))) return null;

      this.#known.add(appId);
    }

    return repository(this.#apps.get([appId]));
  }

  /** Rivet's fork of the app's actor, as namespace.ts calls it. No clone past Rivet's depth: refused. */
  async fork(from: string, to: string): Promise<void> {
    const parent = this.#apps.get([from]);
    const [source, copied] = await Promise.all([parent.resolve(), refsOf(parent)]);
    let overloaded = false;

    try {
      await retryingOverload(async () => {
        try {
          return await this.#apps.fork(source, { key: [to] });
        } catch (e) {
          if (RivetError.isRivetError(e) && e.code === "overloaded") overloaded = true;

          throw e;
        }
      });
    } catch (e) {
      if (!RivetError.isRivetError(e)) throw e;

      if (e.code === "fork_too_deep") throw new LimitError(`${from} is a remix ${FORK_DEPTH} deep, Rivet's fork depth: it can't be remixed (a remix of an app nearer the start can)`);

      if (e.code !== "duplicate_key") throw e;

      // Without a failed try, someone else made `to` since remix looked. After one, `to` is this
      // remix's if it is a copy of `from` as it was read above; else (a publish, a save or another
      // remix made it), or unread, the caller is told. An overload was never seen to leave a child
      // (repros/02-fork-ambiguity.mjs), so this guards the case RivetKit's client warns of.
      const target = this.#apps.get([to]);

      if (!overloaded || !(await hasRefs(target, copied))) throw new ConflictError(`app ${to}`, null, await target.resolve().catch(() => null));
    }

    this.#known.add(to);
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
    let conn: AppConn | null = null;
    let retry: NodeJS.Timeout | undefined;
    let stopped = false;

    const unsubscribe = () => {
      stopped = true;
      clearTimeout(retry);
      void conn?.dispose();
      conn = null;
    };

    return new Promise((resolve) => {
      const firstTry = setTimeout(() => resolve(unsubscribe), FIRST_TRY_MS);

      const settle = () => {
        clearTimeout(firstTry);
        resolve(unsubscribe);
      };

      const connect = () => {
        if (stopped) return;

        const c = handle.connect();
        // A disposed connection's late events do nothing.
        const current = () => !stopped && conn === c;

        conn = c;
        c.on("branchMoved", (e) => {
          if (current() && e.branch === ACTIVE) changed();
        });
        c.onOpen(() => {
          if (!current()) return;

          // Before `watch` resolves on the first open: Dynamic Apps' first load waits for the
          // watch before it reads, so this call costs it no second load (docs/design.md).
          changed();
          settle();
        });
        c.onStatusChange((status) => {
          if (!current() || (status !== "disconnected" && status !== "idle")) return;

          // An attempt failed: RivetKit tries again ("disconnected") or has given up ("idle").
          settle();

          if (status !== "idle") return;

          void c.dispose();
          conn = null;
          retry = setTimeout(connect, RETRY_MS);
        });
      };

      connect();
    });
  }
}
