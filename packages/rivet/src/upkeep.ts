// What an actor that holds a Repository does around its writes: it announces every ref move as
// `branchMoved`, and runs gc on a schedule. The repo actor (repo.ts) and the app actor (app.ts).
import type { GcOutcome, RefChange, Repository } from "grove-store";

// How long after a write that may have left objects no ref reaches (a refused or killed push, a
// deleted or rewound branch) a gc collects them. Many writes share one gc.
const GC_DELAY_MS = Number(process.env.GROVE_GC_DELAY_MS ?? 10 * 60_000);

// A fork may hold its source's dead objects, a crash may leave objects in quarantine: collected
// soon after.
export const GC_SOON_MS = 1000;

// A gc that waited too long for the requests under way (Repository.gc) tries again this soon.
const GC_RETRY_MS = 60_000;

export interface BranchMoved {
  branch: string;
  from: string | null;
  to: string | null;
}

/** The part of an actor's context these helpers use. */
export interface UpkeepCtx {
  state: { gcAt: number; gcId?: string };
  schedule: { after(ms: number, action: string): Promise<string>; cancel(id: string): Promise<boolean> };
  broadcast(name: "branchMoved", event: BranchMoved): void;
}

export function announce(c: UpkeepCtx, moved: RefChange[]) {
  for (const m of moved) c.broadcast("branchMoved", { branch: m.name, from: m.from, to: m.to });
}

/** Schedules a gc unless one is due by then; `gcAt` is actor state, which survives restarts as the schedule does. */
async function scheduleGc(c: UpkeepCtx, ms: number) {
  if (c.state.gcAt > Date.now() && c.state.gcAt <= Date.now() + ms) return;

  const prior = c.state.gcId;

  // The previous alarm still covers GC if scheduling its replacement fails.
  c.state.gcId = await c.schedule.after(ms, "gc");
  c.state.gcAt = Date.now() + ms;

  if (prior !== undefined) await c.schedule.cancel(prior);
}

/** After a write, and on wake: a gc if the repository says one is needed (Repository.needsGc). Safe to repeat. */
export async function gcIfNeeded(c: UpkeepCtx, repo: Repository, ms = GC_DELAY_MS) {
  if (await repo.needsGc()) await scheduleGc(c, ms);
}

/** The scheduled gc: deletes objects no ref reaches, or tries again later if requests kept it waiting. */
export async function runGc(c: UpkeepCtx, repo: Repository): Promise<GcOutcome> {
  const prior = c.state.gcId;

  c.state.gcAt = 0;
  delete c.state.gcId;

  if (prior !== undefined) await c.schedule.cancel(prior);

  const result = await repo.gc();

  if ("deferred" in result) await scheduleGc(c, GC_RETRY_MS);

  return result;
}
