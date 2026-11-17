// The pack a fetch gets: the objects select.ts chose, each as the delta it was pushed as when
// its base is in the pack or on the client. A fetch may want only what the refs reach, and pins
// its wants, and the tags it follows, (pins.ts) until its pack is sent, so a gc meanwhile can't
// take objects from under it. Objects are read a run (RUN_BYTES) at a time, whatever their count.
import type { Budget } from "./budget.js";
import { InputError } from "./errors.js";
import type { PackEntry } from "./format/pack.js";
import { packStream } from "./format/pack-write.js";
import { PIN_MS, pinUnmoved, renewPin, unpin } from "./pins.js";
import { deltaBases, getDeltas, readObjects, runs, storedSizes } from "./reads.js";
import { unreachable } from "./negotiation.js";
import { type Selection, followTags, selectObjects } from "./select.js";
import type { Log } from "./seams.js";
import { READ_BATCH, type Sql, chunks } from "./sql.js";

// Longest delta chain we send, as git's pack.depth: chains grow with each push that deltas
// against what the server had, and a client resolves each link.
const MAX_DEPTH = 50;

/** What the client said it accepts in a pack. */
export interface SendOptions {
  /** ofs-delta: a delta may name its base by its distance back in the pack. */
  ofs: boolean;
  /** thin-pack: a delta's base may be an object the client already has. */
  thin: boolean;
  /** include-tag: annotated tags pointing at objects sent come along. */
  includeTag?: boolean;
}

export interface PackStream {
  objects: number;
  deltas: number;
  /** The packfile, in chunks. */
  chunks: AsyncGenerator<Buffer>;
}

/** Cuts chains longer than MAX_DEPTH, and loops, by sending a link whole. */
function cutChains(oids: string[], sending: Set<string>, base: Map<string, string>) {
  const depth = new Map<string, number>();

  for (const oid of oids) {
    const chain: string[] = [];
    const onChain = new Set<string>();
    let cur = oid;

    while (!depth.has(cur)) {
      const b = base.get(cur);

      if (b === undefined) {
        depth.set(cur, 0);
        break;
      }

      if (!sending.has(b)) {
        depth.set(cur, 1);
        break;
      }

      if (b === cur || onChain.has(b)) {
        base.delete(cur);
        depth.set(cur, 0);
        break;
      }

      chain.push(cur);
      onChain.add(cur);
      cur = b;
    }

    for (const o of chain.toReversed()) {
      const b = base.get(o);
      const n = (b === undefined ? -1 : (depth.get(b) ?? 0)) + 1;

      if (n > MAX_DEPTH) {
        base.delete(o);
        depth.set(o, 0);
      } else depth.set(o, n);
    }
  }
}

interface Plan {
  order: string[];
  base: Map<string, string>;
}

/**
 * Which objects go as deltas, and in what order. An object goes as the delta it was pushed as
 * when its base is in this pack (sent first) or, in a thin pack, already on the client; chains
 * longer than MAX_DEPTH are cut by sending a link whole. A loop of deltas (possible only after
 * gc removed a base and a later push brought it back as a delta) is cut the same way.
 */
async function planPack(d: Sql, { oids, known }: Selection, thin: boolean): Promise<Plan> {
  const sending = new Set(oids);
  const base = new Map<string, string>();

  for (const [oid, b] of await deltaBases(d, oids)) {
    if (sending.has(b) || (thin && known.has(b))) base.set(oid, b);
  }

  cutChains(oids, sending, base);

  // Bases before their deltas: each object after the chain of in-pack bases under it.
  const order: string[] = [];
  const placed = new Set<string>();

  const inPackBase = (o: string) => {
    const b = base.get(o);

    return b !== undefined && sending.has(b) ? b : undefined;
  };

  for (const oid of oids) {
    const chain: string[] = [];

    for (let cur: string | undefined = oid; cur !== undefined && !placed.has(cur); cur = inPackBase(cur)) chain.push(cur);

    for (const o of chain.toReversed()) {
      placed.add(o);
      order.push(o);
    }
  }

  return { order, base };
}

async function* packEntries(d: Sql, { order, base }: Plan, pinned: string, budget: Budget): AsyncGenerator<PackEntry> {
  try {
    yield* entriesOf(d, order, base, pinned, budget);
  } finally {
    await unpin(d, pinned);
  }
}

/** The pack's entries a run at a time, each run charged to the budget's `read` before it is read (sent as stored, not inflated). */
async function* entriesOf(d: Sql, order: string[], base: Map<string, string>, pinned: string, budget: Budget): AsyncGenerator<PackEntry> {
  let renewed = Date.now();

  for (const part of chunks(order, READ_BATCH)) {
    const size = new Map([...(await storedSizes(d, "objects", part.filter((o) => !base.has(o)))), ...(await storedSizes(d, "deltas", part.filter((o) => base.has(o))))]);
    const sized = (oid: string) => ({ oid, stored: size.get(oid)?.stored ?? 0, size: size.get(oid)?.size ?? 0 });

    for (const run of runs(part, (o) => size.get(o)?.stored ?? 0)) {
      // A slow client keeps its pin: renewed well before it would expire, not on every run.
      if (Date.now() - renewed > PIN_MS / 4) {
        await renewPin(d, pinned);
        renewed = Date.now();
      }

      const objs = new Map<string, PackEntry>();

      for await (const o of readObjects(d, run.filter((o) => !base.has(o)).map(sized), budget, false)) objs.set(o.oid, o);

      for (const [oid, delta] of await getDeltas(d, run.filter((o) => base.has(o)).map(sized), budget)) objs.set(oid, { oid, ...delta });

      for (const oid of run) yield objs.get(oid) ?? missing(oid);
    }
  }
}

const missing = (oid: string): never => {
  throw new Error(`missing object ${oid}`);
};

/**
 * The pack of what `wants` reach beyond the `common` objects the client has; InputError (git's
 * "not our ref") for a want no ref reaches. The wants stay pinned until the pack is sent, the pin
 * renewed as it streams; a stream dropped unread lets it lapse PIN_MS after its last renewal. Its
 * planning and its pack are charged to `budget`.
 */
export async function send(d: Sql, log: Log, wants: string[], common: string[], opts: SendOptions, budget: Budget): Promise<PackStream> {
  const t = performance.now();

  // Checked and pinned as of one point (pinUnmoved): no ref moved between the two.
  const { id: pinned } = await pinUnmoved(d, null, async () => {
    const stray = await unreachable(d, wants, budget);

    if (stray !== undefined) throw new InputError(`not our ref ${stray}`);

    return wants;
  });

  try {
    const selection = await selectObjects(d, wants, common, budget);

    // The tags followed are read and pinned as of one point: a tag deleted before it isn't sent, and gc keeps one that is.
    const tags = opts.includeTag ? (await pinUnmoved(d, pinned, () => followTags(d, selection.oids, budget))).roots : [];

    for (const t of tags) selection.oids.push(t);

    const plan = await planPack(d, selection, opts.thin);

    log.info("fetch planned", { objects: plan.order.length, deltas: plan.base.size, common: common.length, ms: Math.round(performance.now() - t) });

    return { objects: plan.order.length, deltas: plan.base.size, chunks: packStream(plan.order.length, packEntries(d, plan, pinned, budget), opts.ofs) };
  } catch (e) {
    await unpin(d, pinned);
    throw e;
  }
}
