// A push: the pack's objects first, in batches, then the refs in one compare-and-set
// transaction. Whatever it stored that no ref reached stays in quarantine, unread, for gc
// (Repository.receive records that gc is needed).
import type { Budget } from "./budget.js";
import { LimitError } from "./errors.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { ingestPack } from "./format/pack-read.js";
import { type RefChange, type RefMove, type RefResult, changesOf, moveRefs } from "./refs.js";
import type { Hooks, Limits, Log } from "./seams.js";
import type { Sql } from "./sql.js";
import { deleteMeta, getPublished, needGc, putStored, readSettings, setMeta } from "./storage.js";

// Well under Rivet's 128 MiB of changed pages per transaction.
const BATCH_BYTES = 8 << 20;

// What a row costs beyond its compressed bytes, roughly: the oid, the type and the index entry.
const ROW_BYTES = 150;

export interface ReceiveResult {
  /** "ok", or why the pack was refused: git's unpack status. */
  unpack: string;
  results: RefResult[];
  moved: RefChange[];
}

interface Context {
  log: Log;
  hooks: Hooks;
  limits: Limits;
}

/** Stores the pack's objects in transactions of about BATCH_BYTES. */
async function storePack(d: Sql, { log, hooks, limits }: Context, pack: Buffer, budget: Budget): Promise<void> {
  const t = performance.now();
  let batches = 0;
  let batch: { o: StoredObject; delta: StoredDelta | undefined }[] = [];
  let size = 0;

  const flush = async () => {
    if (!batch.length) return;

    const b = batch;

    batch = [];
    size = 0;
    await d.transaction(async (tx) => {
      for (const { o, delta } of b) await putStored(tx, o, delta);
    });
    batches++;
    await hooks.afterObjectBatch?.(b.length);
  };

  // A thin pack's bases are what a client can have: objects out of quarantine.
  const n = await ingestPack(pack, (oid, b) => getPublished(d, oid, b), async (o, delta) => {
    batch.push({ o, delta });
    size += o.z.length + (delta?.z.length ?? 0) + ROW_BYTES;

    if (size >= BATCH_BYTES) await flush();
  }, { maxObjectBytes: limits.maxFileBytes }, budget);

  await flush();
  log.info("push stored", { objects: n, transactions: batches, ms: Math.round(performance.now() - t) });
}

export const refused = (moves: RefMove[], unpack: string, reason: string): ReceiveResult => ({
  unpack,
  results: moves.map((m) => ({ name: m.name, ok: false, reason })),
  moved: [],
});

/** The answer to a push of more than `max` bytes: nothing is stored. */
export function tooLargePush(moves: RefMove[], max: number): ReceiveResult {
  const why = `push is over the limit of ${max >> 20} MiB`;

  return refused(moves, why, why);
}

/** A push: its pack's objects stored, then its refs moved, all charged to `budget`. */
export async function receive(d: Sql, ctx: Context, pack: Buffer, moves: RefMove[], budget: Budget): Promise<ReceiveResult> {
  if (pack.length > ctx.limits.maxPushBytes) return tooLargePush(moves, ctx.limits.maxPushBytes);

  try {
    await storePack(d, ctx, pack, budget);
  } catch (e) {
    if (e instanceof LimitError) return refused(moves, e.message, e.message);

    const why = (e instanceof Error ? e.message : String(e)).slice(0, 100);

    ctx.log.warn("push refused", { reason: why });

    return refused(moves, why, "unpack failed");
  }

  await ctx.hooks.beforeRefUpdate?.();

  // Read again with the move: a repository emptied meanwhile (`clear`) is read-only.
  const results = await d.transaction(async (tx) =>
    (await readSettings(tx)).readOnly ? moves.map((m): RefResult => ({ name: m.name, ok: false, reason: "repository is read-only" })) : moveRefs(tx, moves, budget));

  return { unpack: "ok", results, moved: changesOf(results) };
}

/**
 * At a push's end: gc is needed if anything is left in quarantine; the push mark goes if `idle`,
 * asked inside the transaction: a push that begins after writes its mark after it.
 */
export async function settlePushes(d: Sql, idle: () => boolean): Promise<void> {
  await d.transaction(async (tx) => {
    if ((await tx.execute("SELECT 1 FROM quarantine LIMIT 1")).length) await needGc(tx);

    if (idle()) await deleteMeta(tx, "pushStarted");
  });
}

/**
 * The pushes under way in this process (a crash ends them all). gc deletes nothing while one is,
 * or it could refuse the push by deleting its objects first (gc.ts).
 */
export class Pushes {
  #count = 0;

  idle(): boolean {
    return this.#count === 0;
  }

  /**
   * Runs `push` once its `pushStarted` mark is on disk: each push writes it (the same row), so
   * none writes an object without it, whatever happened to another's. At its end, however it
   * ends, gc's mark is set if anything is left in quarantine, and the push mark cleared if no
   * other push is under way. Counted before the mark's write, uncounted however that ends.
   */
  async run<T>(d: Sql, log: Log, push: () => Promise<T>): Promise<T> {
    this.#count++;

    try {
      await setMeta(d, "pushStarted", String(Date.now()));

      return await push();
    } finally {
      this.#count--;

      try {
        await settlePushes(d, () => this.idle());
      } catch (e) {
        // The push's own result stands, its refs may have moved: the mark stays, and the next needsGc settles it.
        log.warn("push mark not settled", { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}
