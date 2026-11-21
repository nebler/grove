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
const GC_SHORT_WAIT_MS = 1_000;
const GC_SHORT_DEFERRALS = Math.ceil(60 * 60_000 / GC_RETRY_MS);

export interface BranchMoved {
  branch: string;
  from: string | null;
  to: string | null;
}

/** The part of an actor's context these helpers use. */
export interface UpkeepCtx {
  state: { gcAt: number; gcDeferrals?: number };
  schedule: {
    after(ms: number, action: string): Promise<string>;
    cancel(id: string): Promise<boolean>;
    list(): Promise<{ id: string; action: string }[]>;
  };
  broadcast(name: "branchMoved", event: BranchMoved): void;
}

export function announce(c: UpkeepCtx, moved: RefChange[]) {
  for (const m of moved) c.broadcast("branchMoved", { branch: m.name, from: m.from, to: m.to });
}

/** Schedules a gc unless one is due by then; `gcAt` is actor state, which survives restarts as the schedule does. */
async function scheduleGc(c: UpkeepCtx, ms: number) {
  const now = Date.now();
  const pending = c.state.gcAt > now;

  if (pending && c.state.gcAt <= now + ms) return;

  const alarms = pending ? await c.schedule.list() : [];

  // Keep the previous alarm until scheduling its replacement succeeds.
  await c.schedule.after(ms, "gc");
  c.state.gcAt = Date.now() + ms;

  for (const { id, action } of alarms) if (action === "gc") await c.schedule.cancel(id);
}

/** After a write, and on wake: a gc if the repository says one is needed (Repository.needsGc). Safe to repeat. */
export async function gcIfNeeded(c: UpkeepCtx, repo: Repository, ms = GC_DELAY_MS) {
  if (await repo.needsGc()) await scheduleGc(c, ms);
}

/** The scheduled gc: deletes objects no ref reaches, or tries again later if requests kept it waiting. */
export async function runGc(c: UpkeepCtx, repo: Repository): Promise<GcOutcome> {
  c.state.gcAt = 0;

  const wait = (c.state.gcDeferrals ?? 0) < GC_SHORT_DEFERRALS ? GC_SHORT_WAIT_MS : undefined;
  const result = await repo.gc(wait);

  if ("deferred" in result) {
    c.state.gcDeferrals = Math.min((c.state.gcDeferrals ?? 0) + 1, GC_SHORT_DEFERRALS);
    await scheduleGc(c, GC_RETRY_MS);
  } else c.state.gcDeferrals = 0;

  return result;
}
