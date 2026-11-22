import { LOCATED_INSERT_ROWS } from "./limits.js";
import { BodyBytes } from "./body.js";
import { PushedObjects } from "./connected.js";
import type { Db } from "./db.js";
import { LimitError } from "./errors.js";
import { parseBundle } from "./format/bundle.js";
import { ingestPack } from "./format/ingest.js";
import { type NewEntry, newPack, putLocated } from "./packs.js";
import { type RefChange, type RefMove, type RefResult, changesOf, checkMoves, moveRefs } from "./refs.js";
import type { Hooks, Limits, Log } from "./seams.js";

export interface ReceiveResult {
  unpack: string;
  results: RefResult[];
  moved: RefChange[];
}

interface Context {
  log: Log;
  hooks: Hooks;
  limits: Limits;
}

async function storePack(d: Db, { log, hooks, limits }: Context, pack: Buffer, pushed: PushedObjects): Promise<void> {
  if (pack.length === 0) return;

  const t = performance.now();
  let id = 0;
  let batches = 0;
  let batch: NewEntry[] = [];

  const begin = async () => {
    id = await newPack(d, pack);
    pushed.pack = id;
  };

  const flush = async () => {
    if (!batch.length) return;

    const rows = batch;

    batch = [];
    await d.transaction((tx) => putLocated(tx, id, rows));
    batches++;
    await hooks.afterObjectBatch?.(rows.length);
  };

  const objectCount = await ingestPack(pack, (oid) => d.publishedObject(oid), async (o, data) => {
    pushed.add(o.oid, o.type, data);
    batch.push(o);

    if (batch.length >= LOCATED_INSERT_ROWS) await flush();
  }, { maxObjectBytes: limits.maxFileBytes, maxObjects: limits.maxObjects }, d.meter, begin);

  await flush();
  log.info("push stored", { objects: objectCount, transactions: batches, ms: Math.round(performance.now() - t) });
}

async function abandon(d: Db, pushed: PushedObjects) {
  const pack = pushed.pack;

  if (pack !== undefined) await d.transaction((tx) => tx.run("UPDATE packs SET state = 'dead' WHERE id = ? AND state = 'quarantine'", pack));
}

export const refused = (moves: RefMove[], unpack: string, reason: string): ReceiveResult => ({
  unpack,
  results: moves.map((m) => ({ name: m.name, ok: false, reason })),
  moved: [],
});

export const UNSTORED = "the pack could not be stored";

export function tooLargePush(moves: RefMove[], max: number): ReceiveResult {
  const why = `push is over the limit of ${max / 2 ** 20} MiB`;

  return refused(moves, why, why);
}

export async function receive(d: Db, ctx: Context, pack: Buffer, moves: RefMove[]): Promise<ReceiveResult> {
  if (pack.length > ctx.limits.maxPushBytes) return tooLargePush(moves, ctx.limits.maxPushBytes);

  const pushed = new PushedObjects();

  try {
    await storePack(d, ctx, pack, pushed);
  } catch (e) {
    await abandon(d, pushed).catch(() => undefined);

    if (e instanceof LimitError) return refused(moves, e.message, e.message);

    ctx.log.warn("push refused", { reason: (e instanceof Error ? e.message : String(e)).slice(0, 300) });

    return refused(moves, UNSTORED, "unpack failed");
  }

  await ctx.hooks.beforeRefUpdate?.();

  const t = performance.now();
  const results = await d.transaction((tx) => moveRefs(tx, moves, pushed));

  ctx.log.info("push checked", { refs: moves.length, ms: Math.round(performance.now() - t) });

  return { unpack: "ok", results, moved: changesOf(results) };
}

export async function receiveBundle(d: Db, ctx: Context, chunks: AsyncIterable<Uint8Array>): Promise<RefChange[]> {
  const max = ctx.limits.maxPushBytes;
  const parts = new BodyBytes(max);
  let receivedBytes = 0;

  for await (const chunk of chunks) {
    receivedBytes += chunk.length;

    if (receivedBytes > max) throw new LimitError(`the request is over the limit of ${max / 2 ** 20} MiB`);

    parts.append(chunk);
  }

  const { refs, pack } = parseBundle(parts.bytes());
  const moves = [...refs].map(([name, to]) => ({ name, expect: null, to }));

  checkMoves(moves, ctx.limits.maxRefBytes);
  const pushed = new PushedObjects();

  await storePack(d, ctx, pack, pushed);
  const results = await d.transaction((tx) => moveRefs(tx, moves, pushed));
  const refused = results.find((r) => !r.ok);

  if (refused && !refused.ok) throw new Error(`clone: ${refused.name}: ${refused.reason}`);

  return changesOf(results);
}
