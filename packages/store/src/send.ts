// Which objects a fetch sends, and the pack that carries them: commits the client lacks, the
// trees and blobs it lacks, and each object as the delta it was pushed as when that's possible.
import { parseCommit, parseTree, tagTarget } from "./format/objects.js";
import type { PackEntry } from "./format/pack.js";
import { packStream } from "./format/pack-write.js";
import type { Log } from "./seams.js";
import type { Sql } from "./sql.js";
import { deltaBases, getDeltas, getMany, getRefs, inflate } from "./storage.js";

const READ_BATCH = 400;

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

/** Of `haves`, the objects this repository has: the client's and our common ground. */
export async function commonObjects(d: Sql, haves: string[]): Promise<string[]> {
  return [...(await getMany(d, haves)).keys()];
}

/** Every commit the client has: the common haves and their ancestors. */
async function commitsHad(d: Sql, common: string[]): Promise<Set<string>> {
  const have = new Set<string>();
  let frontier = common;

  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !have.has(o)));
    const next: string[] = [];

    for (const [oid, o] of objs) {
      if (o.type !== "commit" || have.has(oid)) continue;

      have.add(oid);
      next.push(...parseCommit(inflate(o)).parents);
    }

    frontier = next;
  }

  return have;
}

/** Visits trees breadth-first; `visit` returns false to skip an object (and a tree's contents). */
async function walkTrees(d: Sql, roots: string[], visit: (oid: string) => boolean) {
  let frontier = roots.filter(visit);

  while (frontier.length) {
    const objs = await getMany(d, frontier);
    const next: string[] = [];

    for (const o of objs.values()) {
      for (const e of parseTree(inflate(o))) {
        if (e.mode === "160000" || !visit(e.oid)) continue;

        if (e.mode === "40000") next.push(e.oid);
      }
    }

    frontier = next;
  }
}

interface Selection {
  oids: string[];
  /** Trees and blobs the client has: possible bases of a thin pack. */
  known: Set<string>;
}

/**
 * The objects reachable from `wants` that the client doesn't have: commits not reachable from
 * the common `haves`, and trees and blobs not already in the trees of the commits at that border.
 */
async function selectObjects(d: Sql, wants: string[], common: string[]): Promise<Selection> {
  const have = await commitsHad(d, common);
  const list: string[] = [];
  const seen = new Set<string>();

  const add = (o: string) => {
    if (seen.has(o)) return false;

    seen.add(o);
    list.push(o);

    return true;
  };

  const roots: string[] = [];
  const border = new Set<string>();
  let frontier = wants;

  while (frontier.length) {
    const objs = await getMany(d, frontier.filter((o) => !seen.has(o) && !have.has(o)));
    const next: string[] = [];

    for (const [oid, o] of objs) {
      if (o.type === "tree") {
        roots.push(oid);
        continue;
      }

      if (!add(oid)) continue;

      if (o.type === "tag") {
        const target = tagTarget(inflate(o));

        if (target) next.push(target);
      } else if (o.type === "commit") {
        const cm = parseCommit(inflate(o));

        roots.push(cm.tree);

        for (const p of cm.parents) {
          if (have.has(p)) border.add(p);
          else next.push(p);
        }
      }
    }

    frontier = next;
  }

  const known = new Set<string>();
  const borderTrees = [...(await getMany(d, [...border])).values()].map((o) => parseCommit(inflate(o)).tree);

  await walkTrees(d, borderTrees, (oid) => {
    if (known.has(oid)) return false;

    known.add(oid);

    return true;
  });
  await walkTrees(d, roots.filter((t) => !known.has(t)), (oid) => !known.has(oid) && add(oid));

  return { oids: list, known };
}

/** Annotated tags (from refs) pointing at objects in `oids` that aren't in it yet: git's auto-follow. */
async function followTags(d: Sql, oids: string[]): Promise<string[]> {
  const sent = new Set(oids);
  const tagRefs = [...(await getRefs(d))].flatMap(([n, o]) => (n.startsWith("refs/tags/") ? [o] : []));
  const out: string[] = [];

  for (const [oid, o] of await getMany(d, tagRefs)) {
    const target = o.type === "tag" ? tagTarget(inflate(o)) : null;

    if (target && sent.has(target) && !sent.has(oid)) {
      out.push(oid);
      sent.add(oid);
    }
  }

  return out;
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

async function* packEntries(d: Sql, { order, base }: Plan): AsyncGenerator<PackEntry> {
  for (let i = 0; i < order.length; i += READ_BATCH) {
    const part = order.slice(i, i + READ_BATCH);
    const objs = await getMany(d, part.filter((o) => !base.has(o)));
    const deltas = await getDeltas(d, part.filter((o) => base.has(o)));

    for (const oid of part) {
      const delta = deltas.get(oid);
      const whole = objs.get(oid);

      if (delta) yield { oid, ...delta };
      else if (whole) yield whole;
      else throw new Error(`missing object ${oid}`);
    }
  }
}

/** The pack of what `wants` reach beyond the `common` objects the client has. */
export async function send(d: Sql, log: Log, wants: string[], common: string[], opts: SendOptions): Promise<PackStream> {
  const t = performance.now();
  const selection = await selectObjects(d, wants, common);

  if (opts.includeTag) selection.oids.push(...(await followTags(d, selection.oids)));

  const plan = await planPack(d, selection, opts.thin);

  log.info("fetch planned", { objects: plan.order.length, deltas: plan.base.size, common: common.length, ms: Math.round(performance.now() - t) });

  return { objects: plan.order.length, deltas: plan.base.size, chunks: packStream(plan.order.length, packEntries(d, plan), opts.ofs) };
}
