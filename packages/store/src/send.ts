// The pack a fetch gets, in four steps (`send`):
//   1. Refuse a want no ref reaches (select.ts).
//   2. Choose the objects (select.ts), and the tags of them if asked.
//   3. Plan the pack: which objects go as the delta they were pushed as, and in what order.
//   4. Stream it: each object's stored bytes, read a run (RUN_BYTES) at a time, behind its
//      header (format/pack-write.ts). Nothing is inflated or compressed again.
// No gc runs until the pack is sent: Repository.send holds its share of the lock until then.
import { type Db, runs } from "./db.js";
import { InputError } from "./errors.js";
import type { PackEntry } from "./format/pack.js";
import { packStream } from "./format/pack-write.js";
import { type Selection, followTags, selectObjects, unreachable } from "./select.js";
import type { Log } from "./seams.js";
import { READ_BATCH, chunks } from "./sql.js";

// The longest delta chain we send, as git's pack.depth. Chains grow with each push that deltas
// against what the server had, and a client resolves every link.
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

/** The pack of what `wants` reach beyond the `common` commits the client has; InputError ("not our ref") for a want no ref reaches. */
export async function send(d: Db, log: Log, wants: string[], common: string[], opts: SendOptions): Promise<PackStream> {
  const t = performance.now();

  const stray = await unreachable(d, wants);

  if (stray !== undefined) throw new InputError(`not our ref ${stray}`);

  const selection = await selectObjects(d, wants, common);

  if (opts.includeTag) for (const tag of await followTags(d, selection.oids)) selection.oids.push(tag);

  const plan = await planPack(d, selection, opts.thin);

  log.info("fetch planned", { objects: plan.order.length, deltas: plan.base.size, common: common.length, ms: Math.round(performance.now() - t) });

  return { objects: plan.order.length, deltas: plan.base.size, chunks: packStream(plan.order.length, entriesOf(d, plan), opts.ofs) };
}

/** Cuts chains longer than MAX_DEPTH, and loops, by sending one link of each whole (deleting its `base`). */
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

export interface Plan {
  order: string[];
  base: Map<string, string>;
}

/**
 * Which objects go as deltas, and in what order. An object goes as the delta it was pushed as
 * when its base is in this pack (and is sent before it) or, in a thin pack, already on the
 * client. A loop of deltas can happen only after gc deleted a base and a later push brought it
 * back as a delta of its own delta; it is cut like a chain that is too long.
 */
export async function planPack(d: Db, { oids, known }: Selection, thin: boolean): Promise<Plan> {
  const sending = new Set(oids);
  const base = new Map<string, string>();

  for (const [oid, b] of await d.deltaBases(oids)) {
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

/**
 * The pack's entries in plan order, READ_BATCH at a time: one query each for the objects and the
 * deltas brings their sizes and the small ones' bytes; the larger ones are read a run at a time.
 */
async function* entriesOf(d: Db, { order, base }: Plan): AsyncGenerator<PackEntry> {
  for (const part of chunks(order, READ_BATCH)) {
    const objects = await d.lookUpToSend("objects", part.filter((o) => !base.has(o)));
    const deltas = await d.lookUpToSend("deltas", part.filter((o) => base.has(o)));
    const ready = new Map([...objects.ready, ...deltas.ready].map((e) => [e.oid, e]));
    const later = new Map([...objects.later, ...deltas.later].map((s) => [s.oid, s]));

    for (const run of runs(part, (o) => later.get(o)?.stored ?? 0)) {
      const large = run.flatMap((o) => later.get(o) ?? []);

      for await (const o of d.objectsToSend(large.filter((s) => !base.has(s.oid)))) ready.set(o.oid, o);

      for (const [oid, delta] of await d.deltas(large.filter((s) => base.has(s.oid)))) ready.set(oid, { oid, ...delta });

      for (const oid of run) {
        yield ready.get(oid) ?? missing(oid);
        ready.delete(oid);
      }
    }
  }
}

const missing = (oid: string): never => {
  throw new Error(`missing object ${oid}`);
};
