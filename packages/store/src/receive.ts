import { LOCATED_INSERT_ROWS } from "./limits.js";
import { BodyBytes } from "./body.js";
import { PushedObjects } from "./connected.js";
import type { Db } from "./db.js";
import { LimitError, TooLargeError } from "./errors.js";
import { parseBundle } from "./format/bundle.js";
import { ingestPack } from "./format/ingest.js";
import { BodyTimeoutError } from "./http-body.js";
import { type NewEntry, PackWriter, putLocated } from "./packs.js";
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

async function storePack(d: Db, { log, hooks, limits }: Context, body: AsyncIterable<Uint8Array>, pushed: PushedObjects): Promise<void> {
  const t = performance.now();
  const writer = new PackWriter(d);
  let batches = 0;
  let batch: NewEntry[] = [];

  const flush = async () => {
    if (!batch.length) return;

    const rows = batch;
    const id = await writer.pack();

    batch = [];
    await d.transaction((tx) => putLocated(tx, id, rows));
    batches++;
    await hooks.afterObjectBatch?.(rows.length);
  };

  try {
    const read = await ingestPack(body, writer, (oid) => d.publishedObject(oid), async (o, data) => {
      pushed.add(o.oid, o.type, data);
      batch.push(o);

      if (batch.length >= LOCATED_INSERT_ROWS) await flush();
    }, { maxObjectBytes: limits.maxFileBytes, maxObjects: limits.maxObjects }, d.meter);

    pushed.pack = await writer.end();
    await flush();

    if (pushed.pack === undefined) return;

    log.info("push stored", { objects: read.objects, transactions: batches, rereads: read.rereads, bases: read.peakBaseBytes, ms: Math.round(performance.now() - t) });
  } catch (e) {
    pushed.pack = undefined;
    await writer.discard().catch(() => undefined);
    throw e;
  }
}

export async function* bytesOf(pack: Uint8Array): AsyncGenerator<Uint8Array> {
  if (pack.length) yield pack;
}

export async function* within(body: AsyncIterable<Uint8Array>, max: number): AsyncGenerator<Uint8Array> {
  let bytes = 0;

  for await (const chunk of body) {
    bytes += chunk.length;

    if (bytes > max) throw new TooLargeError(max);

    yield chunk;
  }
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

export async function receive(d: Db, ctx: Context, pack: AsyncIterable<Uint8Array>, moves: RefMove[]): Promise<ReceiveResult> {
  const pushed = new PushedObjects(ctx.limits.maxObjects);

  try {
    await storePack(d, ctx, within(pack, ctx.limits.maxPushBytes), pushed);
  } catch (e) {
    if (e instanceof BodyTimeoutError) throw e;

    if (e instanceof TooLargeError) return tooLargePush(moves, e.max);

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
  const pushed = new PushedObjects(ctx.limits.maxObjects);

  await storePack(d, ctx, bytesOf(pack), pushed);
  const results = await d.transaction((tx) => moveRefs(tx, moves, pushed));
  const refused = results.find((r) => !r.ok);

  if (refused && !refused.ok) throw new Error(`clone: ${refused.name}: ${refused.reason}`);

  return changesOf(results);
}
