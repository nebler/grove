import { type Admission, Repository } from "grove-store";
import { ACTIVE_BRANCH, RELEASES_BRANCH, SOURCE_BRANCH, filesAt, inHistory } from "grove-releases";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { runStoreAction } from "./errors.js";
import { APP_LIMITS } from "./limits.js";
import { actorLog } from "./log.js";
import { type StoreCtx, carriedEncoded, storeActions } from "./store-actions.js";
import { GC_SOON_MS, gcIfNeeded } from "./upkeep.js";
import { type WireCommit, decodeWireCommit } from "./wire-commit.js";

const APP_READ_RESULT_BYTES = 14 << 20;

export interface AppRefs {
  source: string | null;
  releases: string | null;
  active: string | null;
}

export function appActor(admission: Admission) {
  const store = storeActions<StoreCtx, WireCommit>({
    admission, limits: APP_LIMITS, logOf: (c) => actorLog(["app", ...c.key]), run: runStoreAction, commitInput: decodeWireCommit, refMoves: (moves) => moves,
  });

  const { repoOf } = store;

  return actor({
    state: { gcAt: 0, gcDeferrals: 0 },
    createVars: (): StoreCtx["vars"] => ({ repo: null }),
    db: db({ onMigrate: (d) => new Repository(d).migrate() }),
    onCreate: (c) => new Repository(c.db).init({ defaultBranch: "main", readOnly: false }),
    onWake: (c) => gcIfNeeded(c, repoOf(c), GC_SOON_MS),
    actions: {
      resolveRef: (c, ref: string) => runStoreAction(() => repoOf(c).resolve(ref)),
      appRefs: (c) => runStoreAction(async (): Promise<AppRefs> => {
        const all = await repoOf(c).refs();

        return { source: all.get(SOURCE_BRANCH) ?? null, releases: all.get(RELEASES_BRANCH) ?? null, active: all.get(ACTIVE_BRANCH) ?? null };
      }),
      commit: store.commit,
      updateRefs: store.updateRefs,
      read: (c, ref: string, path: string) => runStoreAction(() => carriedEncoded(repoOf(c).read(ref, path), APP_READ_RESULT_BYTES)),
      inHistory: (c, branch: string, oid: string) => runStoreAction(() => inHistory(repoOf(c), branch, oid)),
      files: (c, commit: string) => store.runCarried(() => filesAt(repoOf(c), commit)),
      log: store.log,
      diff: store.diff,
      gc: store.gc,
    },
  });
}
