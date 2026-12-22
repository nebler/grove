import { ERROR_TEXT_LIMIT, LOCATED_INSERT_ROWS, LOCATED_TRANSACTION_ROWS } from "./limits.js";
import { Bases } from "./bases.js";
import { BodyBytes } from "./body.js";
import { PushedObjects } from "./connected.js";
import type { Db, Tx } from "./db.js";
import { InputError, LimitError, TooLargeError } from "./errors.js";
import { withHandle } from "./format/addon.js";
import { parseBundle } from "./format/bundle.js";
import { type Checks, checks } from "./format/checked.js";
import { ingestPack } from "./format/ingest.js";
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

interface StorePackEnd {
  write(tx: Tx): Promise<void>;
  committed(): void;
}

const stopsBetweenPackAndRefs = (hooks: Hooks) => hooks.afterObjectBatch !== undefined || hooks.beforeRefUpdate !== undefined;

async function storePack(d: Db, { log, hooks, limits }: Context, body: AsyncIterable<Uint8Array>, pushed: PushedObjects, graph: Checks): Promise<StorePackEnd | undefined> {
  const t = performance.now();
  const writer = new PackWriter(d);
  const bases = new Bases(d);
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
    const read = await ingestPack(body, writer, (oid, upcoming) => bases.read(oid, upcoming), (o, data) => {
      if (o.type !== "blob" && data !== undefined && !pushed.has(o.oid) && graph.offer(o.oid, o.type, data)) d.meter.charge("bytes", data.length);

      pushed.add(o.oid, o.type, undefined);
      batch.push(o);

      return batch.length >= (writer.id === undefined ? LOCATED_INSERT_ROWS : LOCATED_TRANSACTION_ROWS) ? flush() : undefined;
    }, { maxObjectBytes: limits.maxFileBytes, maxObjects: limits.maxObjects }, d.meter);

    await bases.flush();

    const last = batch;

    batch = [];

    const stored = () => log.info("push stored", { objects: read.objects, transactions: batches, rereads: read.rereads, bases: read.peakBaseBytes, ms: Math.round(performance.now() - t) });

    if (writer.id === undefined && writer.length > 0 && !stopsBetweenPackAndRefs(hooks)) {
      return {
        write: async (tx) => {
          pushed.pack = await writer.endIn(tx, last);
        },
        committed: stored,
      };
    }

    pushed.pack = await writer.end(last);

    if (pushed.pack === undefined) return undefined;

    if (last.length) {
      batches++;
      await hooks.afterObjectBatch?.(last.length);
    }

    stored();

    return undefined;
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

function repeatedRef(moves: RefMove[]): boolean {
  if (moves.length < 2) return false;

  const names = new Set<string>();

  for (const { name } of moves) {
    if (names.has(name)) return true;

    names.add(name);
  }

  return false;
}

function movedAndClosed(tx: Tx, moves: RefMove[], pushed: PushedObjects, graph: Checks): Promise<RefResult[]> {
  return withHandle(() => graph.close(), async () => {
    const repeated = repeatedRef(moves);
    const results = await moveRefs(tx, repeated ? [] : moves, { pushed, check: { lent: graph } });

    return repeated ? refused(moves, "ok", "failed to update refs").results : results;
  });
}

export async function receive(d: Db, ctx: Context, pack: AsyncIterable<Uint8Array>, moves: RefMove[]): Promise<ReceiveResult> {
  const pushed = new PushedObjects(ctx.limits.maxObjects, 0);
  const graph = checks();

  try {
    return await received(d, ctx, pack, moves, pushed, graph);
  } finally {
    graph.close();
  }
}

async function received(d: Db, ctx: Context, pack: AsyncIterable<Uint8Array>, moves: RefMove[], pushed: PushedObjects, graph: Checks): Promise<ReceiveResult> {
  let packStored = false;
  let results: RefResult[];

  try {
    const storePackEnd = await storePack(d, ctx, within(pack, ctx.limits.maxPushBytes), pushed, graph);

    packStored = storePackEnd === undefined;
    await ctx.hooks.beforeRefUpdate?.();

    const t = performance.now();

    results = await storedAndMoved(d, moves, pushed, graph, storePackEnd && {
      write: storePackEnd.write,
      committed: () => {
        packStored = true;
        storePackEnd.committed();
      },
    });
    ctx.log.info("push checked", { refs: moves.length, ms: Math.round(performance.now() - t) });
  } catch (e) {
    if (packStored) throw e;

    if (e instanceof TooLargeError) return tooLargePush(moves, e.max);

    if (e instanceof LimitError) return refused(moves, e.message, e.message);

    if (!(e instanceof InputError)) throw e;

    ctx.log.warn("push refused", { reason: e.message.slice(0, ERROR_TEXT_LIMIT) });

    return refused(moves, UNSTORED, "unpack failed");
  }

  return { unpack: "ok", results, moved: changesOf(results) };
}

async function storedAndMoved(d: Db, moves: RefMove[], pushed: PushedObjects, graph: Checks, storePackEnd: StorePackEnd | undefined, accept: (results: RefResult[]) => void = () => undefined): Promise<RefResult[]> {
  const moved = async (tx: Tx) => {
    const results = await movedAndClosed(tx, moves, pushed, graph);

    accept(results);

    return results;
  };

  if (storePackEnd === undefined) return d.transaction(moved);

  const forgetting = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (e) {
      if (pushed.pack !== undefined) d.cache.forget(pushed.pack);

      throw e;
    }
  };

  const results = await forgetting(d.transaction((tx) => forgetting((async () => {
    await storePackEnd.write(tx);

    return moved(tx);
  })())));

  storePackEnd.committed();

  return results;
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
  const pushed = new PushedObjects(ctx.limits.maxObjects, 0);
  const graph = checks();

  try {
    return await bundleMoved(d, await storePack(d, ctx, bytesOf(pack), pushed, graph), moves, pushed, graph);
  } finally {
    graph.close();
  }
}

async function bundleMoved(d: Db, storePackEnd: StorePackEnd | undefined, moves: RefMove[], pushed: PushedObjects, graph: Checks): Promise<RefChange[]> {
  return changesOf(await storedAndMoved(d, moves, pushed, graph, storePackEnd, (results) => {
    for (const r of results) if (!r.ok) throw new Error(`clone: ${r.name}: ${r.reason}`);
  }));
}
