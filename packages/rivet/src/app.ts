import {
  type Admission, BusyError, type CommitInput, type FileMode, ConflictError, InputError, LimitError, type Limits, NotFoundError, ReadOnlyError, type RefMove, Repository, type Sql,
} from "grove-store";
import { ACTIVE_BRANCH, RELEASES_BRANCH, SOURCE_BRANCH, filesAt, inHistory } from "grove-releases";
import { UserError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { actorLog } from "./log.js";
import { GC_SOON_MS, announce, gcAfterWrite, gcIfNeeded, runGc } from "./upkeep.js";

export const APP_LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 10 << 20, maxRefBytes: 1 << 20 };

export const STORE_ERRORS = { conflict: ConflictError, busy: BusyError, limit: LimitError, invalid_input: InputError, not_found: NotFoundError, read_only: ReadOnlyError };

export const STORE_CODES = ["conflict", "busy", "limit", "invalid_input", "not_found", "read_only"] as const;

const storeErrorCodeOf = (e: Error) => STORE_CODES.find((code) => e instanceof STORE_ERRORS[code]) ?? null;

export interface ConflictMetadata {
  ref: string;
  expected: string | null;
  current: string | null;
}

export function conflictUserError(e: ConflictError): UserError {
  const metadata: ConflictMetadata = { ref: e.ref, expected: e.expected, current: e.current };

  return new UserError(e.message, { code: "conflict", metadata });
}

export function storeUserError(err: Error): Error {
  if (err instanceof ConflictError) return conflictUserError(err);

  const code = storeErrorCodeOf(err);

  return code === null ? err : new UserError(err.message, { code });
}

export async function runStoreAction<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw storeUserError(e instanceof Error ? e : new Error(String(e)));
  }
}

export interface WireCommit extends Omit<CommitInput, "changes"> {
  changes: Record<string, string | null>;
  bytes: Record<string, string>;
  modes?: Record<string, FileMode>;
}

export function decodeWireCommit(wire: WireCommit): CommitInput {
  const { bytes, modes, ...commit } = wire;
  const binaryEntries = Object.entries(bytes).map(([path, base64]): [string, Uint8Array] => [path, Buffer.from(base64, "base64")]);
  const contents: [string, string | Uint8Array | null][] = [...Object.entries(wire.changes), ...binaryEntries];

  const withModes = contents.map(([path, content]) => {
    const mode = modes === undefined || !Object.hasOwn(modes, path) ? undefined : modes[path];

    return [path, mode === undefined || content === null ? content : { mode, content }];
  });

  return { ...commit, changes: Object.fromEntries(withModes) };
}

interface Vars {
  repo: Repository | null;
}

export interface AppRefs {
  source: string | null;
  releases: string | null;
  active: string | null;
}

export function appActor(admission: Admission) {
  const repoOf = (c: { db: Sql; vars: Vars; key: string[] }): Repository => {
    c.vars.repo ??= new Repository(c.db, { log: actorLog(["app", ...c.key]), limits: APP_LIMITS, admission });

    return c.vars.repo;
  };

  return actor({
    state: { gcAt: 0, gcDeferrals: 0 },
    createVars: (): Vars => ({ repo: null }),
    db: db({ onMigrate: (d) => new Repository(d).migrate() }),
    onCreate: (c) => new Repository(c.db).init({ defaultBranch: "main", readOnly: false }),
    onWake: (c) => gcIfNeeded(c, repoOf(c), GC_SOON_MS),
    actions: {
      resolveRef: (c, ref: string) => runStoreAction(() => repoOf(c).resolve(ref)),
      appRefs: (c) => runStoreAction(async (): Promise<AppRefs> => {
        const all = await repoOf(c).refs();

        return { source: all.get(SOURCE_BRANCH) ?? null, releases: all.get(RELEASES_BRANCH) ?? null, active: all.get(ACTIVE_BRANCH) ?? null };
      }),
      commit: (c, input: WireCommit) => runStoreAction(async () => {
        const repo = repoOf(c);

        try {
          const result = await repo.commit(decodeWireCommit(input));

          announce(c, [result.moved]);

          return result;
        } finally {
          await gcAfterWrite(c, repo, actorLog(["app", ...c.key]));
        }
      }),
      updateRefs: (c, moves: RefMove[]) => runStoreAction(async () => {
        const repo = repoOf(c);
        const result = await repo.updateRefs(moves);

        announce(c, result.moved);
        await gcAfterWrite(c, repo, actorLog(["app", ...c.key]));

        return result;
      }),
      read: (c, ref: string, path: string) => runStoreAction(async () => {
        const data = await repoOf(c).read(ref, path);

        return data === null ? null : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
      }),
      inHistory: (c, branch: string, oid: string) => runStoreAction(() => inHistory(repoOf(c), branch, oid)),
      files: (c, commit: string) => runStoreAction(() => filesAt(repoOf(c), commit)),
      log: (c, ref: string, opts: { limit?: number; offset?: number }) => runStoreAction(() => repoOf(c).log(ref, opts)),
      diff: (c, from: string, to: string) => runStoreAction(() => repoOf(c).diff(from, to)),
      gc: (c) => runStoreAction(() => runGc(c, repoOf(c))),
    },
  });
}
