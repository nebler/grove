import type { GcOutcome, Log, RefChange, Repository } from "grove-store";

const GC_DELAY_MS = Number(process.env.GROVE_GC_DELAY_MS ?? 10 * 60_000);

export const GC_SOON_MS = 1000;

const GC_RETRY_MS = 60_000;
const GC_BRIEF_WAIT_MS = 1_000;
const GC_BRIEF_PHASE_MS = 60 * 60_000;
const GC_BRIEF_ATTEMPTS = Math.ceil(GC_BRIEF_PHASE_MS / GC_RETRY_MS);

export interface BranchMoved {
  branch: string;
  from: string | null;
  to: string | null;
}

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

async function scheduleGc(c: UpkeepCtx, delayMs: number) {
  const now = Date.now();
  const hasPendingAlarm = c.state.gcAt > now;

  if (hasPendingAlarm && c.state.gcAt <= now + delayMs) return;

  const previousAlarms = hasPendingAlarm ? await c.schedule.list() : [];

  await c.schedule.after(delayMs, "gc");
  c.state.gcAt = Date.now() + delayMs;

  for (const { id, action } of previousAlarms) if (action === "gc") await c.schedule.cancel(id);
}

export async function gcIfNeeded(c: UpkeepCtx, repo: Repository, delayMs = GC_DELAY_MS) {
  if (await repo.needsGc()) await scheduleGc(c, delayMs);
}

export async function gcAfterWrite(c: UpkeepCtx, repo: Repository, log: Log, delayMs = GC_DELAY_MS) {
  try {
    await gcIfNeeded(c, repo, delayMs);
  } catch (e) {
    log.warn("could not schedule gc after a write", { error: e instanceof Error ? e.message : String(e) });
  }
}

export async function runGc(c: UpkeepCtx, repo: Repository): Promise<GcOutcome> {
  c.state.gcAt = 0;

  const deferrals = c.state.gcDeferrals ?? 0;
  const lockWaitMs = deferrals < GC_BRIEF_ATTEMPTS ? GC_BRIEF_WAIT_MS : undefined;
  const result = await repo.gc(lockWaitMs);

  if ("deferred" in result) {
    c.state.gcDeferrals = Math.min(deferrals + 1, GC_BRIEF_ATTEMPTS);
    await scheduleGc(c, GC_RETRY_MS);
  } else {
    c.state.gcDeferrals = 0;
    await gcIfNeeded(c, repo);
  }

  return result;
}
