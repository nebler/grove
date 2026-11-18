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

/** What the host uses of the app actor's handle; rivetApps' typed client has it (tsc checks that there). */
interface AppHandle {
  resolve(): Promise<string>;
  connect(): AppConn;
  resolveRef(ref: string): Promise<string | null>;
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
    if (content instanceof Uint8Array) bytes.push([path, Buffer.from(content).toString("base64")]);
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
    const source = await this.#apps.get([from]).resolve();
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

      // Rivet makes one child per key: after an overloaded try that may have made it, the key is
      // this call's own. Without one, someone else made `to` since remix looked.
      if (!overloaded) throw new ConflictError(`app ${to}`, null, await this.#apps.get([to]).resolve());
    }

    this.#known.add(to);
  }
}

/**
 * A watch on the app actor's `branchMoved` events for `active`. Events sent while no connection is
 * open are lost (a broadcast, not a delivery), so every connection that opens calls `changed`, the
 * first included. RivetKit reconnects a dropped connection by itself; where it gives up (no actor
 * for the app yet, an actor destroyed, a refused token) the watch connects again RETRY_MS later,
 * until unsubscribed. `watch` resolves when the first connection opens, or when it gives up: for an
 * app that has no actor yet the subscription is not live then, and its first open calls `changed`.
 * An open connection keeps the app's actor awake (docs/design.md, "Releases", says what that costs).
 */
export class RivetWatch implements Watch {
  readonly #apps: AppActors;

  constructor(apps: AppActors) {
    this.#apps = apps;
  }

  watch(appId: string, changed: () => void): Promise<() => void> {
    const handle = this.#apps.get([appId]);
    let conn: AppConn | null = null;
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;

    const unsubscribe = () => {
      stopped = true;
      clearTimeout(timer);
      void conn?.dispose();
      conn = null;
    };

    return new Promise((settled) => {
      const connect = () => {
        const c = handle.connect();

        conn = c;
        c.on("branchMoved", (e) => {
          if (e.branch === ACTIVE) changed();
        });
        c.onOpen(() => {
          changed();
          settled(unsubscribe);
        });
        c.onStatusChange((status) => {
          if (status !== "idle" || stopped || conn !== c) return;

          settled(unsubscribe);
          void c.dispose();
          conn = null;
          timer = setTimeout(connect, RETRY_MS);
        });
      };

      connect();
    });
  }
}
