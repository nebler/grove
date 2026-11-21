// One app of grove-releases = one Rivet actor, keyed [appId]: a grove-store Repository on the
// actor's SQLite. Its actions are the store's direct calls grove-releases makes, and gc; every ref
// move is broadcast as `branchMoved`, which the releases' watch follows (releases.ts). No git
// HTTP, and nothing of grove-artifacts: no namespace, tokens, names or error codes.
//
// Only the host's code calls these actions, through Rivet's engine with its token: the arguments
// are the trusted calls of the threat model (docs/design.md). App ids, which users choose, are
// checked by grove-releases before they name an actor.
import {
  type Admission, BusyError, type CommitInput, ConflictError, InputError, LimitError, type Limits, NotFoundError, ReadOnlyError, type RefMove, Repository, type Sql,
} from "grove-store";
import { filesAt, inHistory } from "grove-releases";
import { UserError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { actorLog } from "./log.js";
import { GC_SOON_MS, announce, gcIfNeeded, runGc } from "./upkeep.js";

/**
 * A file (an artifact) of 10 MiB, not the repo actor's 32. It travels in one action as base64
 * (WireCommit): 13.3 MiB. RivetKit refused an action whose base64 result was 16 MiB (an artifact
 * of 12 MiB; 11 MiB loaded), and its BARE encoding caps any message at 32 MiB (registry.ts).
 */
export const LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 10 << 20, maxRefBytes: 1 << 20 };

/** The store's errors a caller acts on, by the code they travel under; releases.ts makes them again. */
export const STORE_ERRORS = { conflict: ConflictError, busy: BusyError, limit: LimitError, invalid_input: InputError, not_found: NotFoundError, read_only: ReadOnlyError };

// `busy` before `limit`: a BusyError is a LimitError too, and the first match names it.
export const STORE_CODES = ["conflict", "busy", "limit", "invalid_input", "not_found", "read_only"] as const;

const storeErrorCodeOf = (e: Error) => STORE_CODES.find((code) => e instanceof STORE_ERRORS[code]) ?? null;

/** Runs an action; the store's errors reach the caller as UserErrors with their code, a conflict with where the ref is. */
async function runStoreAction<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    const code = storeErrorCodeOf(err);

    if (code === null) throw err;

    const metadata = err instanceof ConflictError ? { ref: err.ref, expected: err.expected, current: err.current } : undefined;

    throw new UserError(err.message, metadata === undefined ? { code } : { code, metadata });
  }
}

/**
 * A commit as it travels: bytes as base64 strings. RivetKit's client makes a Uint8Array argument or
 * result base64 itself, a byte at a time into a string, which took 740 MB of heap for 30 MiB;
 * Buffer's base64 is native.
 */
export interface WireCommit extends Omit<CommitInput, "changes"> {
  /** Text files, and deletions (null). */
  changes: Record<string, string | null>;
  /** Files of bytes, as base64. */
  bytes: Record<string, string>;
}

function decodeWireCommit(wire: WireCommit): CommitInput {
  const { bytes, ...commit } = wire;
  const binaryEntries = Object.entries(bytes).map(([path, base64]): [string, Uint8Array] => [path, Buffer.from(base64, "base64")]);

  // fromEntries defines each path as a key, `__proto__` too, where assigning it would set the prototype.
  return { ...commit, changes: Object.fromEntries([...Object.entries(wire.changes), ...binaryEntries]) };
}

interface Vars {
  repo: Repository | null;
}

const APP_REFS = ["refs/heads/source", "refs/heads/releases", "refs/heads/active"];

export function appActor(admission: Admission) {
  const repoOf = (c: { db: Sql; vars: Vars; key: string[] }): Repository => {
    c.vars.repo ??= new Repository(c.db, { log: actorLog(["app", ...c.key]), limits: LIMITS, admission });

    return c.vars.repo;
  };

  return actor({
    state: { gcAt: 0, gcDeferrals: 0 },
    createVars: (): Vars => ({ repo: null }),
    db: db({ onMigrate: (d) => new Repository(d).migrate() }),
    onCreate: (c) => new Repository(c.db).init({ defaultBranch: "main", readOnly: false }),
    // A fork may hold its source's dead objects; a crash, objects in quarantine.
    onWake: (c) => gcIfNeeded(c, repoOf(c), GC_SOON_MS),
    actions: {
      // Not `resolve`: a handle's own resolve() gives the actor's id.
      resolveRef: (c, ref: string) => runStoreAction(() => repoOf(c).resolve(ref)),
      /** The app's three branches (APP_REFS, in order) from one read: what they were together, for a remix's comparison. */
      appRefs: (c) => runStoreAction(async () => {
        const all = await repoOf(c).refs();

        return APP_REFS.map((ref) => all.get(ref) ?? null);
      }),
      commit: (c, input: WireCommit) => runStoreAction(async () => {
        const result = await repoOf(c).commit(decodeWireCommit(input));

        // Sent only after the commit is durable, so a listener never sees a change a rollback undid.
        announce(c, [result.moved]);
        await gcIfNeeded(c, repoOf(c));

        return result;
      }),
      updateRefs: (c, moves: RefMove[]) => runStoreAction(async () => {
        const result = await repoOf(c).updateRefs(moves);

        announce(c, result.moved);
        await gcIfNeeded(c, repoOf(c));

        return result;
      }),
      /** A file's bytes, as base64 (WireCommit says why). */
      read: (c, ref: string, path: string) => runStoreAction(async () => {
        const data = await repoOf(c).read(ref, path);

        return data === null ? null : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
      }),
      /** grove-releases' walks, here so each is one call: whether `oid` is on `branch` (HISTORY_DEPTH back), and a commit's files. */
      inHistory: (c, branch: string, oid: string) => runStoreAction(() => inHistory(repoOf(c), branch, oid)),
      files: (c, commit: string) => runStoreAction(() => filesAt(repoOf(c), commit)),
      log: (c, ref: string, opts: { limit?: number; offset?: number }) => runStoreAction(() => repoOf(c).log(ref, opts)),
      diff: (c, from: string, to: string) => runStoreAction(() => repoOf(c).diff(from, to)),
      /** Deletes objects no ref reaches; runs on a schedule after a write that may have left some. */
      gc: (c) => runStoreAction(() => runGc(c, repoOf(c))),
    },
  });
}
