// A push, and a clone's bundle, which lands the same way:
//   1. Read the pack (format/ingest.ts) and store its objects in transactions of about
//      PUSH_BATCH_BYTES, each new object in quarantine.
//   2. Move the refs in one transaction, each by compare-and-set, and each only once the graph it
//      names is whole (refs.ts, connected.ts). The objects a move checked leave quarantine.
// What the push stored that no ref reached stays in quarantine, which nothing reads, until gc
// deletes it. A crash between the steps leaves the same: Repository.needsGc sees it on start.
import { PUSH_BATCH_BYTES, PUSH_OBJECT_ROW_BYTES } from "./limits.js";
import { BodyBytes } from "./body.js";
import { PushedObjects } from "./connected.js";
import type { Db, NewObject } from "./db.js";
import { LimitError } from "./errors.js";
import { parseBundle } from "./format/bundle.js";
import { ingestPack } from "./format/ingest.js";
import { type RefChange, type RefMove, type RefResult, changesOf, checkMoves, moveRefs } from "./refs.js";
import type { Hooks, Limits, Log } from "./seams.js";

// A batch's size: well under Rivet's 128 MiB of changed pages per transaction.

// What a row costs beyond its compressed bytes, roughly: the oid, the type and the index entry.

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

/** Stores the pack's objects in transactions of about PUSH_BATCH_BYTES; returns them, for the check of the ref moves to walk in memory. */
async function storePack(d: Db, { log, hooks, limits }: Context, pack: Buffer): Promise<PushedObjects> {
  const pushed = new PushedObjects();
  const t = performance.now();
  let batches = 0;
  let batch: NewObject[] = [];
  let size = 0;

  const flush = async () => {
    if (!batch.length) return;

    const b = batch;

    batch = [];
    size = 0;
    await d.transaction((tx) => tx.putObjects(b));
    batches++;
    await hooks.afterObjectBatch?.(b.length);
  };

  // A thin pack's bases are objects the client has: only those out of quarantine.
  const n = await ingestPack(pack, (oid) => d.publishedObject(oid), async (o, delta, data) => {
    pushed.add(o.oid, o.type, data);
    batch.push({ o, delta });
    size += o.z.length + (delta?.z.length ?? 0) + PUSH_OBJECT_ROW_BYTES;

    if (size >= PUSH_BATCH_BYTES) await flush();
  }, { maxObjectBytes: limits.maxFileBytes, maxObjects: limits.maxObjects }, d.meter);

  await flush();
  log.info("push stored", { objects: n, transactions: batches, ms: Math.round(performance.now() - t) });

  return pushed;
}

export const refused = (moves: RefMove[], unpack: string, reason: string): ReceiveResult => ({
  unpack,
  results: moves.map((m) => ({ name: m.name, ok: false, reason })),
  moved: [],
});

/** What a pusher is told when its pack could not be stored for any reason but a limit; the log has the reason. */
export const UNSTORED = "the pack could not be stored";

/** The answer to a push of more than `max` bytes: nothing is stored. */
export function tooLargePush(moves: RefMove[], max: number): ReceiveResult {
  const why = `push is over the limit of ${max / 2 ** 20} MiB`;

  return refused(moves, why, why);
}

/** A push: its pack's objects stored, then its refs moved. The door checked its moves (`checkMoves`). */
export async function receive(d: Db, ctx: Context, pack: Buffer, moves: RefMove[]): Promise<ReceiveResult> {
  if (pack.length > ctx.limits.maxPushBytes) return tooLargePush(moves, ctx.limits.maxPushBytes);

  let pushed: PushedObjects;

  try {
    pushed = await storePack(d, ctx, pack);
  } catch (e) {
    if (e instanceof LimitError) return refused(moves, e.message, e.message);

    // A pack git wouldn't send, a thin one whose base a gc removed since git chose it, or a
    // failure of the storage or of this code: its text may be the host's (an SQL or storage
    // error), so it goes to the log and not to the pusher.
    ctx.log.warn("push refused", { reason: (e instanceof Error ? e.message : String(e)).slice(0, 300) });

    return refused(moves, UNSTORED, "unpack failed");
  }

  await ctx.hooks.beforeRefUpdate?.();

  const t = performance.now();
  const results = await d.transaction((tx) => moveRefs(tx, moves, pushed));

  ctx.log.info("push checked", { refs: moves.length, ms: Math.round(performance.now() - t) });

  return { unpack: "ok", results, moved: changesOf(results) };
}

/**
 * A clone: the whole bundle read into memory, as a push's pack is, so a bundle over a push's
 * limit (the clone cap) is LimitError before anything is stored. Then its pack is stored and its
 * refs made, each where none was. Throws if any ref is refused: the make then fails and its
 * repository is destroyed.
 */
export async function receiveBundle(d: Db, ctx: Context, chunks: AsyncIterable<Uint8Array>): Promise<RefChange[]> {
  const max = ctx.limits.maxPushBytes;
  const parts = new BodyBytes(max);
  let n = 0;

  for await (const chunk of chunks) {
    n += chunk.length;

    if (n > max) throw new LimitError(`the request is over the limit of ${max / 2 ** 20} MiB`);

    parts.append(chunk);
  }

  const { refs, pack } = parseBundle(parts.bytes());
  const moves = [...refs].map(([name, to]) => ({ name, expect: null, to }));

  checkMoves(moves, ctx.limits.maxRefBytes);
  const pushed = await storePack(d, ctx, pack);
  const results = await d.transaction((tx) => moveRefs(tx, moves, pushed));
  const refused = results.find((r) => !r.ok);

  if (refused && !refused.ok) throw new Error(`clone: ${refused.name}: ${refused.reason}`);

  return changesOf(results);
}
