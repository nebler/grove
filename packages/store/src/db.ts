import { TAG_COMPRESSED_PREFIX_BYTES, DELTA_BASE_BATCH_IDS, INLINE_OBJECT_BYTES, LOCATED_PAGE_ROWS, OBJECT_INSERT_ROWS, READ_BATCH_IDS, REF_PAGE_ROWS, RUN_BYTES, TIP_LINE_BYTES, TIP_PREFIX_BYTES } from "./limits.js";
import { tagTarget } from "./format/addon.js";
import type { ObjectType, WalkBodyType } from "./format/objects.js";
import { type PackEntry, type StoredObject, TYPE_NUM } from "./format/pack.js";
import { compress, decompress, inflatedPrefix } from "./format/zlib.js";
import type { Meter } from "./meter.js";
import { PackCache, type Packed, PackReader, entryHead, isDelta } from "./packs.js";
import { type Gate, chunks } from "./sql.js";
import { type CandidateRow, type MetaKey, PARENT_INDEX_ID_COST_BYTES, inflatedCost } from "./statements.js";
import { storedObject } from "./storage.js";

export const ROOT_COMMIT_PARENT = "";

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

export interface Sized {
  oid: string;
  type: ObjectType;
  size: number;
  stored: number;
  z?: Buffer;
  packed?: Packed;
}

export interface SizedForCheck extends Sized {
  quarantined: boolean;
  unpublishedPack: number | undefined;
}

export type FoundForCheck = { oid: string; type: ObjectType; quarantined: false } | (SizedForCheck & { quarantined: true });

export interface Body {
  oid: string;
  type: ObjectType;
  data: Buffer;
}

export interface WalkBody {
  oid: string;
  type: WalkBodyType;
  data: Buffer;
}

export interface StoredPack {
  id: number;
  bytes: number;
  rows: number;
  count: number;
}

export interface StoredCopy {
  objects: number;
  packs: StoredPack[];
  lastLoose: number;
}

export type EntryRow = { at: number; len: number; baseAt: number | null; base: string | null; baseStored: number };

export type Sendable = { oid: string; type: ObjectType; size: number; stored: number; packed?: Packed };

type Visible = "stored" | { check: number | undefined };

const packedOf = (r: CandidateRow): Packed | undefined =>
  r.pack === null || r.at === null ? undefined : { pack: r.pack, at: r.at, len: r.stored, baseAt: r.baseAt, base: r.base };

export function* runs<T>(items: Iterable<T>, bytes: (t: T) => number): Generator<T[]> {
  let run: T[] = [];
  let n = 0;

  for (const t of items) {
    if (run.length && n + bytes(t) > RUN_BYTES) {
      yield run;
      run = [];
      n = 0;
    }

    run.push(t);
    n += bytes(t);
  }

  if (run.length) yield run;
}


const TREE_LINE = /^tree ([0-9a-f]{40})\n/;

function treeLine(z: Buffer): string | null {
  const prefix = inflatedPrefix(z, TIP_LINE_BYTES);

  return prefix === null ? null : (TREE_LINE.exec(prefix.subarray(0, 46).toString("latin1"))?.[1] ?? null);
}



function refPrefixRangeEnd(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

export class Db {
  readonly sql: Gate;
  readonly meter: Meter;
  readonly cache: PackCache;
  readonly #packs: PackReader;

  constructor(sql: Gate, meter: Meter, cache = new PackCache()) {
    this.sql = sql;
    this.meter = meter;
    this.cache = cache;
    this.#packs = new PackReader(this.sql, meter, cache);
  }

  metered(meter: Meter): Db {
    return new Db(this.sql, meter, this.cache);
  }

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.sql.transaction((tx) => fn(new Tx(tx, this.meter, this.cache)));
  }

  async #candidates(oids: string[], visible: Visible, maxInlineBytes = 0, query: "candidates" | "commitAndTagCandidates" = "candidates"): Promise<CandidateRow[]> {
    if (!oids.length) return [];

    const check = Number(visible !== "stored");
    const own = visible === "stored" ? null : visible.check ?? null;
    const ids = [...new Set(oids)];

    if (query === "commitAndTagCandidates") return this.sql.fixed(query, ids);

    if (maxInlineBytes === 0 && query === "candidates") return this.sql.fixed("candidatesWithoutBodies", ids, check, own);

    return this.sql.charged(this.meter, "candidates", ids, maxInlineBytes, check, own);
  }

  async #found(oids: string[], visible: Visible, maxInlineBytes = 0, query: "candidates" | "commitAndTagCandidates" = "candidates"): Promise<SizedForCheck[]> {
    return (await this.#candidates(oids, visible, maxInlineBytes, query)).map((row) => ({
      ...this.#decodeSized(row),
      quarantined: Boolean(row.quarantined),
      unpublishedPack: row.rank === 2 ? row.pack ?? undefined : undefined,
    }));
  }

  async #body(oid: string, visible: Visible, published: boolean, type?: ObjectType, callerOwnsBytes = false): Promise<GitObject | null> {
    const most = this.#sqlBytes();

    const [loose] = type === undefined ? await this.sql.charged(this.meter, published ? "publishedLooseObject" : "looseObject", oid, most)
      : await this.sql.charged(this.meter, "publishedTypedLooseObject", oid, most, type);

    if (loose) {
      if (loose.compressedHex === null) this.meter.charge("bytes", inflatedCost(loose));

      const chunkSize = callerOwnsBytes ? Math.max(64, loose.size + 1) : undefined;

      return { type: loose.type, data: decompress(Buffer.from(loose.compressedHex ?? "", "hex"), loose.size, chunkSize) };
    }

    const [found] = await this.#candidates([oid], visible);
    const packed = found && !(published && found.quarantined) ? packedOf(found) : undefined;

    if (!found || !packed || (type !== undefined && found.type !== type)) return null;

    const [data] = await this.#packs.resolve([{ packed, size: found.size }]);

    return data ? { type: found.type, data: callerOwnsBytes ? Buffer.from(data) : data } : null;
  }

  object(oid: string): Promise<GitObject | null> {
    return this.#body(oid, "stored", false);
  }

  objectForCheck(oid: string, own: number | undefined): Promise<GitObject | null> {
    return this.#body(oid, { check: own }, false);
  }

  publishedObject(oid: string): Promise<GitObject | null> {
    return this.#body(oid, "stored", true);
  }

  async lookUpPublished(oids: string[]): Promise<Sized[]> {
    return (await this.#candidates(oids, "stored")).filter((r) => !r.quarantined).map((r) => this.#decodeSized(r));
  }

  async publishedTagTargets(oids: string[]): Promise<Map<string, string | null>> {
    const found = await this.#publishedTagPrefixes(oids);
    const tags = found.filter((t) => t.pack === null);
    const targets = await this.#packedTagTargets(found.filter((t) => t.pack !== null));
    const deferredPrefixes = await this.#readTagPrefixes(tags.filter((t) => t.compressedHex === null));
    const needWholeTag: CandidateRow[] = [];

    for (const tag of tags) {
      const prefix = tag.compressedHex ?? deferredPrefixes.get(tag.oid);

      if (prefix === undefined) {
        targets.set(tag.oid, null);
        continue;
      }

      const truncated = tag.stored > TAG_COMPRESSED_PREFIX_BYTES;
      const target = tagTarget(Buffer.from(prefix, "hex"), truncated);

      targets.set(tag.oid, target === "more" ? null : target);

      if (target === "more") needWholeTag.push(tag);
    }

    for await (const tag of this.#looseObjects(needWholeTag, (item) => item.stored)) {
      const target = tagTarget(tag.z, false);

      if (target === "more") throw new Error(`${tag.oid}: the core asked for more of a whole stream`);

      targets.set(tag.oid, target);
    }

    return targets;
  }

  async #packedTagTargets(tags: CandidateRow[]): Promise<Map<string, string | null>> {
    const targets = new Map<string, string | null>();

    const located = tags.flatMap((r) => {
      const packed = packedOf(r);

      return packed ? [{ row: r, packed }] : [];
    });

    const entries = await this.#packs.entries(located.map((t) => t.packed));

    for (const [i, { row, packed }] of located.entries()) {
      const entry = entries[i];

      if (!entry) continue;

      const head = entryHead(entry);
      const z = head.code === TYPE_NUM.tag ? entry.subarray(head.payload) : compress((await this.#packs.resolve([{ packed, size: row.size }]))[0] ?? Buffer.alloc(0));
      const target = tagTarget(z, false);

      if (target === "more") throw new Error(`${row.oid}: the core asked for more of a whole stream`);

      targets.set(row.oid, target);
    }

    return targets;
  }

  #publishedTagPrefixes(oids: string[]): Promise<CandidateRow[]> {
    const prefixesFit = this.meter.left("bytes") >= TAG_COMPRESSED_PREFIX_BYTES * oids.length;
    const ids = [...new Set(oids)];

    return this.sql.charged(this.meter, "publishedTagPrefixes", ids, prefixesFit);
  }

  async #readTagPrefixes(tags: CandidateRow[]): Promise<Map<string, string>> {
    if (tags.length === 0) return new Map();

    const rows = await this.sql.charged(this.meter, "tagPrefixes", tags);

    return new Map(rows.map(({ oid, compressedHex }) => [oid, compressedHex]));
  }

  lookUp(oids: string[]): Promise<Sized[]> {
    return this.#found(oids, "stored", this.#inlineBytesPerId(oids.length));
  }

  async lookUpOfType(oids: string[], type: ObjectType): Promise<Sized[]> {
    return (await this.#found(oids, "stored", this.#inlineBytesPerId(oids.length))).filter((s) => s.type === type);
  }

  lookUpCommitsAndTags(oids: string[]): Promise<Sized[]> {
    return this.#found(oids, "stored", 0, "commitAndTagCandidates");
  }

  async lookUpForCheck(oids: string[], own?: number): Promise<FoundForCheck[]> {
    if (!oids.length) return [];

    const maxInline = this.#inlineBytesPerId(oids.length);
    const rows = await this.sql.charged(this.meter, "checkCandidates", [...new Set(oids)], maxInline, own ?? null);

    return rows.map((row): FoundForCheck => {
      if (!row.quarantined) return { oid: row.oid, type: row.type, quarantined: false };

      const { size, stored } = row;

      if (size === null || stored === null) throw new Error(`${row.oid}: a quarantined object's lookup has no size`);

      return { ...this.#decodeSized({ ...row, size, stored }), quarantined: true, unpublishedPack: row.rank === 2 ? row.pack ?? undefined : undefined };
    });
  }

  #inlineBytesPerId(ids: number): number {
    if (ids > READ_BATCH_IDS) throw new RangeError(`one inline lookup takes at most ${READ_BATCH_IDS} ids`);

    return Math.floor(this.#sqlBytes() / READ_BATCH_IDS);
  }

  #sqlBytes(): number {
    return Math.min(Number.MAX_SAFE_INTEGER, this.meter.left("bytes"));
  }

  #decodeSized(row: CandidateRow): Sized {
    const object: Sized = { oid: row.oid, type: row.type, size: row.size, stored: row.stored };
    const packed = packedOf(row);

    if (packed) object.packed = packed;

    if (row.compressedHex !== null) object.z = Buffer.from(row.compressedHex, "hex");

    return object;
  }

  async *bodies(items: Sized[]): AsyncGenerator<Body> {
    const loose = items.filter((i) => !i.packed);

    for await (const o of this.#looseObjects(loose, inflatedCost)) yield { oid: o.oid, type: o.type, data: decompress(o.z, o.size) };

    for (const run of runs(items.filter((i) => i.packed), (i) => i.size)) {
      const data = await this.#packs.resolve(run.flatMap((i) => (i.packed ? [{ packed: i.packed, size: i.size }] : [])));

      for (const [k, i] of run.entries()) {
        const d = data[k];

        if (d) yield { oid: i.oid, type: i.type, data: d };
      }
    }
  }

  async toSend(oids: string[]): Promise<Map<string, Sendable>> {
    const out = new Map<string, Sendable>();

    for (const r of await this.sql.fixed("toSend", [...new Set(oids)])) {
      const packed = packedOf(r);

      out.set(r.oid, packed ? { oid: r.oid, type: r.type, size: r.size, stored: r.stored, packed } : { oid: r.oid, type: r.type, size: r.size, stored: r.stored });
    }

    return out;
  }

  async *packedToSend(items: Sendable[], bases: Map<string, string | undefined>): AsyncGenerator<PackEntry> {
    for (const run of runs(items, (i) => i.stored)) {
      const located = run.flatMap((i) => (i.packed ? [i.packed] : []));
      const entries = await this.#packs.entries(located, true);

      for (const [k, i] of run.entries()) {
        const entry = entries[k];

        if (!entry || !i.packed) continue;

        const head = entryHead(entry);
        const base = bases.get(i.oid);
        const z = entry.subarray(head.payload);

        if (!isDelta(head.code)) yield { oid: i.oid, type: i.type, size: i.size, z };
        else if (base !== undefined) yield { oid: i.oid, base, size: head.size, z };
        else {
          const [data] = await this.#packs.resolve([{ packed: i.packed, size: i.size }]);

          if (data) yield { oid: i.oid, type: i.type, size: i.size, z: compress(data) };
        }
      }
    }
  }

  storedCopy(wants: string[]): Promise<StoredCopy | undefined> {
    return this.transaction(async (tx) => {
      const [state] = await tx.sql.fixed("storedCopyState", wants);

      if (!state?.clean || state.tips !== state.wanted) return undefined;

      const [live] = await tx.sql.fixed("livePackCount");
      const n = live?.n ?? 0;

      const packs = await tx.sql.charged(this.meter, "livePacksToCopy", n);

      const [loose] = await tx.sql.fixed("looseCount");

      const copied = packs.map((p) => {
        const count = Number.parseInt(p.head, 16);

        return { id: p.id, bytes: p.bytes, rows: p.rows ?? count, count };
      });

      return {
        objects: copied.reduce((n, p) => n + p.rows, loose?.n ?? 0),
        packs: copied,
        lastLoose: loose?.last ?? 0,
      };
    });
  }

  storedBytes(pack: number, from: number, to: number): AsyncGenerator<Buffer> {
    return this.#packs.bytesBetween(pack, from, to);
  }

  sharedRuns(pack: number, from: number, to: number): AsyncGenerator<Buffer> {
    return this.#packs.runsBetween(pack, from, to);
  }

  storedEntries(list: Packed[]): Promise<Buffer[]> {
    return this.#packs.entries(list, true);
  }

  async *entryRows(pack: number): AsyncGenerator<EntryRow[]> {
    for (let after = -1; ;) {
      const rows = await this.sql.page("entriesToSplice", pack, after);

      if (rows.length) yield rows;

      if (rows.length < LOCATED_PAGE_ROWS) return;

      after = rows.at(-1)?.at ?? after;
    }
  }

  async *looseUpTo(last: number): AsyncGenerator<StoredObject> {
    for (let after = 0; ;) {
      const page = await this.sql.page("looseAfter", after, last);

      yield* this.#looseObjects(page, (i) => i.stored);

      if (page.length < READ_BATCH_IDS) return;

      after = page.at(-1)?.n ?? after;
    }
  }

  async lookUpToSend(oids: string[]): Promise<{ ready: PackEntry[]; later: { oid: string; stored: number; size: number }[] }> {
    const ready: PackEntry[] = [];
    const later: { oid: string; stored: number; size: number }[] = [];

    if (!oids.length) return { ready, later };

    const maxInlineBytes = Math.min(INLINE_OBJECT_BYTES, this.#inlineBytesPerId(oids.length));

    const rows = await this.sql.charged(this.meter, "looseToSend", oids, maxInlineBytes);

    for (const { oid, type, size, stored, compressedHex } of rows) {
      if (compressedHex === null) {
        later.push({ oid, stored, size });
        continue;
      }

      ready.push({ oid, type, size, z: Buffer.from(compressedHex, "hex") });
    }

    return { ready, later };
  }

  objectsToSend(items: { oid: string; stored: number; size: number }[]): AsyncGenerator<StoredObject> {
    return this.#looseObjects(items, (i) => i.stored);
  }

  async* #looseObjects(items: (Sized | { oid: string; stored: number; size: number })[], cost: (i: { stored: number; size: number }) => number): AsyncGenerator<StoredObject> {
    for (const i of items) if ("z" in i && i.z) yield { oid: i.oid, type: i.type, size: i.size, z: i.z };

    for (const run of runs(items.filter((i) => !("z" in i && i.z)), (i) => i.stored)) {
      const rows = await this.sql.charged(this.meter, "looseObjects", run.map((i) => i.oid), run.reduce((n, i) => n + cost(i), 0));
      const byOid = new Map(rows.map((r) => [r.oid, r]));

      for (const { oid } of run) {
        const r = byOid.get(oid);

        if (r) yield storedObject(r);
      }
    }
  }

  async* refPages(prefix = "refs/"): AsyncGenerator<{ name: string; oid: string }[]> {
    const end = refPrefixRangeEnd(prefix);
    let after = prefix;

    for (;;) {
      const rows = await this.sql.page("refsBetween", after, end, Math.min(REF_PAGE_ROWS, this.meter.left("items") + 1));

      this.meter.charge("items", rows.length);

      if (rows.length) yield rows;

      if (rows.length < REF_PAGE_ROWS) return;

      after = rows.at(-1)?.name ?? after;
    }
  }

  async refs(): Promise<Map<string, string>> {
    const refs = new Map<string, string>();

    for await (const page of this.refPages()) for (const r of page) refs.set(r.name, r.oid);

    return refs;
  }

  async ref(name: string): Promise<string | null> {
    const [r] = await this.sql.fixed("refByName", name);

    return r?.oid ?? null;
  }

  async clashingRef(dirs: string[], name: string): Promise<string | null> {
    const childPrefix = `${name}/`;

    const [r] = await this.sql.page("clashingRef", dirs, childPrefix, refPrefixRangeEnd(childPrefix));

    return r?.name ?? null;
  }

  async publishedType(oid: string): Promise<ObjectType | null> {
    const [r] = await this.#candidates([oid], "stored");

    return r && !r.quarantined ? r.type : null;
  }

  async sizeOf(oid: string): Promise<number | null> {
    const [r] = await this.#candidates([oid], "stored");

    return r?.size ?? null;
  }

  published(oids: string[]): Promise<Set<string>> {
    return this.#ids(oids, (r) => !r.quarantined);
  }

  publishedCommits(oids: string[]): Promise<Set<string>> {
    return this.#ids(oids, (r) => !r.quarantined && r.type === "commit");
  }

  async #ids(oids: string[], keep: (r: CandidateRow) => boolean): Promise<Set<string>> {
    const out = new Set<string>();

    for (const part of chunks(oids, READ_BATCH_IDS)) {
      for (const r of await this.#candidates(part, "stored")) if (keep(r)) out.add(r.oid);
    }

    return out;
  }

  async deltaBases(oids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();

    for (const part of chunks(oids, DELTA_BASE_BATCH_IDS)) {
      const found = await this.#candidates(part, "stored");
      const byEntry = found.filter((r) => r.baseAt !== null);

      for (const r of found) if (r.base !== null) out.set(r.oid, r.base);

      if (byEntry.length) {
        const rows = await this.sql.fixed("baseIdsAt", byEntry.map((r): [number | null, number | null] => [r.pack, r.baseAt]));

        for (const r of rows) {
          const delta = byEntry[r.i];

          if (delta) out.set(delta.oid, r.base);
        }
      }
    }

    return out;
  }

  async ancestors(oids: string[]): Promise<string[]> {
    const fit = Math.floor(this.#sqlBytes() / PARENT_INDEX_ID_COST_BYTES);

    const rows = await this.sql.charged(this.meter, "ancestors", oids, fit);

    return rows.map((r) => r.oid);
  }

  async nearestAncestors(oids: string[], most: number): Promise<string[]> {
    if (this.meter.left("bytes") < most * PARENT_INDEX_ID_COST_BYTES) return [];

    return (await this.sql.charged(this.meter, "nearestAncestors", oids, most)).map((r) => r.oid);
  }

  async singleParentLine(oid: string, most: number): Promise<{ oid: string; n: number }> {
    const [end] = await this.sql.charged(this.meter, "singleParentLine", oid, most);

    return end ?? { oid, n: 0 };
  }

  async commitTreeFromPrefix(oid: string): Promise<string | null> {
    const [loose] = await this.sql.charged(this.meter, "commitPrefix", oid);

    if (loose) return loose.type === "commit" ? treeLine(Buffer.from(loose.prefix, "hex")) : null;

    const [found] = await this.#candidates([oid], "stored");
    const packed = found?.type === "commit" ? packedOf(found) : undefined;

    if (!packed) return null;

    const [entry] = await this.#packs.entries([{ ...packed, len: Math.min(packed.len, TIP_PREFIX_BYTES) }]);
    const head = entry && entryHead(entry);

    return entry && head?.code === TYPE_NUM.commit ? treeLine(entry.subarray(head.payload)) : null;
  }

  async hasTrigger(name: string): Promise<boolean> {
    return (await this.sql.fixed("trigger", name)).length > 0;
  }

  async *commitsAfter(after: string): AsyncGenerator<Body> {
    for (;;) {
      const page = await this.sql.page("commitsAfter", after);

      const last = page.at(-1);

      if (!last) return;

      yield* this.bodies(await this.lookUpCommitsAndTags(page.map((r) => r.oid)));
      after = last.oid;
    }
  }

  async verdicts(oids: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();

    for (const part of chunks(oids, READ_BATCH_IDS)) {
      const rows = await this.sql.fixed("verdicts", part);

      for (const r of rows) out.set(`${r.oid} ${r.kind}`, r.problem);
    }

    return out;
  }

  async meta(k: MetaKey): Promise<string | null> {
    const [r] = await this.sql.fixed("meta", k);

    return r?.v ?? null;
  }

  async firstParentPage(oid: string, most: number): Promise<string[]> {
    const rows = await this.sql.charged(this.meter, "firstParentPage", oid, most);

    return rows.map((r) => r.oid);
  }

  async *bodiesInOrder(oids: string[]): AsyncGenerator<[string, Body | undefined]> {
    const sized = new Map((await this.lookUp(oids)).map((row) => [row.oid, row]));

    for (const batch of runs(oids, (oid) => sized.get(oid)?.size ?? 0)) {
      const objects = batch.flatMap((oid) => sized.get(oid) ?? []);
      const bodies = new Map<string, Body>();

      for await (const body of this.bodies(objects)) bodies.set(body.oid, body);

      for (const oid of batch) yield [oid, bodies.get(oid)];
    }
  }

  async namedReadRef(head: string, name: string, readBody: boolean): Promise<{ name: string; oid: string; body: Buffer | null } | null> {
    const [ref] = await this.sql.charged(this.meter, "namedReadRef", head, name, readBody, readBody ? this.#sqlBytes() : 0);

    if (!ref) return null;

    const body = ref.compressedHex === null ? null : decompress(Buffer.from(ref.compressedHex, "hex"), ref.size);

    return { name: ref.name, oid: ref.oid, body };
  }

  publishedObjectOfType(oid: string, type: ObjectType): Promise<GitObject | null> {
    return this.#body(oid, "stored", true, type);
  }

  async fileBytes(oid: string, published: boolean): Promise<Buffer | null> {
    const object = await this.#body(oid, "stored", published, published ? "blob" : undefined, true);

    return object?.data ?? null;
  }
}

export async function insertParentRows(sql: Gate, rows: [string, string][]): Promise<void> {
  if (rows.length) await sql.write("putParents", rows);
}

export interface NewObject {
  o: StoredObject;
}

export class Tx extends Db {
  putParents(rows: [string, string][]): Promise<void> {
    return insertParentRows(this.sql, rows);
  }

  async storedAlready(oids: string[]): Promise<Set<string>> {
    const stored = new Set<string>();

    for (const part of chunks(oids, READ_BATCH_IDS)) for (const r of await this.sql.fixed("storedAlready", part)) stored.add(r.oid);

    return stored;
  }

  async putObjects(rows: NewObject[]): Promise<void> {
    for (const part of chunks(rows, OBJECT_INSERT_ROWS)) {
      await this.sql.write("quarantineNew", part.map((r) => r.o.oid));

      await this.sql.write("putObjects", part.map(({ o }): [string, ObjectType, number, Uint8Array] => [o.oid, o.type, o.size, o.z]));
    }
  }
}
