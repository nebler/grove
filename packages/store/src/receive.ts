// A push: the pack's objects first, in batches, then the refs in one compare-and-set
// transaction. A crash in between leaves only objects no ref reaches, which gc removes.
import { LimitError } from "./errors.js";
import type { StoredDelta, StoredObject } from "./format/pack.js";
import { ingestPack } from "./format/pack-read.js";
import { type RefChange, type RefMove, type RefResult, changesOf, moveRefs } from "./refs.js";
import type { Hooks, Limits, Log } from "./seams.js";
import type { Sql } from "./sql.js";
import { getObject, putStored } from "./storage.js";

// Well under Rivet's 128 MiB of changed pages per transaction.
const BATCH_BYTES = 8 << 20;

// What a row costs beyond its compressed bytes, roughly: the oid, the type and the index entry.
const ROW_BYTES = 150;

export interface ReceiveResult {
  /** "ok", or why the pack was refused: git's unpack status. */
  unpack: string;
  results: RefResult[];
  moved: RefChange[];
  /** False when objects may be stored that no ref reaches: a gc's job. */
  clean: boolean;
}

interface Context {
  log: Log;
  hooks: Hooks;
  limits: Limits;
}

/** How far a push's storing got: a refusal after the first batch leaves objects for gc. */
interface Stored {
  batches: number;
}

/** Stores the pack's objects in transactions of about BATCH_BYTES. */
async function storePack(d: Sql, { log, hooks, limits }: Context, pack: Buffer, stored: Stored): Promise<void> {
  const t = performance.now();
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
    stored.batches++;
    await hooks.afterObjectBatch?.(b.length);
  };

  const n = await ingestPack(pack, (oid) => getObject(d, oid), async (o, delta) => {
    batch.push({ o, delta });
    size += o.z.length + (delta?.z.length ?? 0) + ROW_BYTES;

    if (size >= BATCH_BYTES) await flush();
  }, { maxObjects: limits.maxObjects, maxObjectBytes: limits.maxFileBytes });

  await flush();
  log.info("push stored", { objects: n, transactions: stored.batches, ms: Math.round(performance.now() - t) });
}

const refused = (moves: RefMove[], unpack: string, reason: string, clean: boolean): ReceiveResult => ({
  unpack,
  results: moves.map((m) => ({ name: m.name, ok: false, reason })),
  moved: [],
  clean,
});

/** The answer to a push of more than `max` bytes: nothing is stored. */
export function tooLargePush(moves: RefMove[], max: number): ReceiveResult {
  const why = `push is over the limit of ${max >> 20} MiB`;

  return refused(moves, why, why, true);
}

export async function receive(d: Sql, ctx: Context, pack: Buffer, moves: RefMove[]): Promise<ReceiveResult> {
  if (pack.length > ctx.limits.maxPushBytes) return tooLargePush(moves, ctx.limits.maxPushBytes);

  const stored: Stored = { batches: 0 };

  try {
    await storePack(d, ctx, pack, stored);
  } catch (e) {
    const clean = stored.batches === 0;

    if (e instanceof LimitError) return refused(moves, e.message, e.message, clean);

    const why = (e instanceof Error ? e.message : String(e)).slice(0, 100);

    ctx.log.warn("push refused", { reason: why });

    return refused(moves, why, "unpack failed", clean);
  }

  await ctx.hooks.beforeRefUpdate?.();

  const results = await d.transaction((tx) => moveRefs(tx, moves));

  return { unpack: "ok", results, moved: changesOf(results), clean: results.every((r) => r.ok) };
}
