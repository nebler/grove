import { TAG_COMPRESSED_PREFIX_BYTES, TAG_INFLATED_HEADER_BYTES, DELTA_BASE_BATCH_IDS, INLINE_OBJECT_BYTES, LOCATED_PAGE_ROWS, OBJECT_INSERT_ROWS, READ_BATCH_IDS, REF_PAGE_ROWS, RUN_BYTES, TIP_LINE_BYTES, TIP_PREFIX_BYTES } from "./limits.js";
import { tagTarget } from "./format/addon.js";
import type { ObjectType, WalkBodyType } from "./format/objects.js";
import { type PackEntry, type StoredObject, TYPE_NUM } from "./format/pack.js";
import { compress, decompress, inflatedPrefix } from "./format/zlib.js";
import type { Meter } from "./meter.js";
import { PackCache, type Packed, PackReader, entryHead, isDelta } from "./packs.js";
import { Gate, type Sql, type SqlValue, chunks, marks } from "./sql.js";
import { type ObjectRow, storedObject } from "./storage.js";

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

export type EntryRow = { at: number; len: number; baseAt: number | null; baseStored: number };

export type Sendable = { oid: string; type: ObjectType; size: number; stored: number; packed?: Packed };

type Visible = "stored" | { check: number | undefined };

type CandidateRow = {
  oid: string; type: ObjectType; size: number; stored: number; quarantined: number; rank: number;
  pack: number | null; at: number | null; baseAt: number | null; base: string | null; compressedHex: string | null;
};

const ASKED = "json_each(?)";

const OLDEST_LIVE_FIRST = `min(CASE WHEN p.state = 'live' THEN l.pack - ${Number.MAX_SAFE_INTEGER} ELSE l.pack END) AS pick`;

const candidates = (types: string, inline: string) => `SELECT j.value AS oid, o.type, o.size, length(o.z) AS stored,
    j.value IN (SELECT oid FROM quarantine) AS quarantined, 0 AS rank, NULL AS pack, NULL AS at, NULL AS baseAt, NULL AS base,
    CASE WHEN ${inline} THEN hex(o.z) END AS compressedHex, NULL AS pick
    FROM ${ASKED} j JOIN objects o ON o.oid = j.value${types.replace("type", "o.type")}
  UNION ALL
  SELECT j.value, l.type, l.size, l.len, CASE WHEN p.state = 'live' THEN j.value IN (SELECT oid FROM quarantine) ELSE 1 END,
    CASE WHEN p.state = 'live' THEN 1 ELSE 2 END, l.pack, l.at, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, NULL,
    ${OLDEST_LIVE_FIRST}
    FROM ${ASKED} j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack
    WHERE (p.state = 'live' OR (? AND (p.state = 'dead' OR p.id = ?)))
      AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value)${types.replace("type", "l.type")}
    GROUP BY j.value`;

const SMALL_WALK_BODY = `? AND o.type <> 'blob' AND length(o.z) <= ${INLINE_OBJECT_BYTES} AND max(length(o.z), o.size) <= ? AND (NOT ? OR j.value IN (SELECT oid FROM quarantine))`;
const CANDIDATES = candidates("", SMALL_WALK_BODY);
const COMMIT_AND_TAG_CANDIDATES = candidates(" AND type IN ('commit', 'tag')", SMALL_WALK_BODY);

const STORED = `SELECT j.value AS oid, o.type, o.size, length(o.z) AS stored, 0 AS quarantined, 0 AS rank,
    NULL AS pack, NULL AS at, NULL AS baseAt, NULL AS base, NULL AS compressedHex, NULL AS pick FROM ${ASKED} j JOIN objects o ON o.oid = j.value
  UNION ALL
  SELECT j.value, l.type, l.size, l.len, 0, 1, l.pack, l.at, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, NULL, min(l.pack)
    FROM ${ASKED} j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack AND p.state = 'live'
    WHERE NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value) GROUP BY j.value`;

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

const PARENT_INDEX_ID_COST_BYTES = 100;

const TREE_LINE = /^tree ([0-9a-f]{40})\n/;

function treeLine(z: Buffer): string | null {
  const prefix = inflatedPrefix(z, TIP_LINE_BYTES);

  return prefix === null ? null : (TREE_LINE.exec(prefix.subarray(0, 46).toString("latin1"))?.[1] ?? null);
}

const inflatedCost = (o: { stored: number; size: number }) => Math.max(o.stored, o.size);

function inlineCost(rows: { stored: number; size: number; compressedHex: string | null }[]): number {
  let n = 0;

  for (const r of rows) if (r.compressedHex !== null) n += inflatedCost(r);

  return n;
}

function inlineStored(rows: { stored: number; compressedHex: string | null }[]): number {
  let n = 0;

  for (const r of rows) if (r.compressedHex !== null) n += r.stored;

  return n;
}

function looseTagPrefixesRead(rows: CandidateRow[]): number {
  let n = 0;

  for (const r of rows) if (r.pack === null && r.compressedHex !== null) n += tagPrefixReadCost(r);

  return n;
}

const nothing = () => 0;

const stepsTaken = (rows: { n: number }[]) => rows[0]?.n ?? 0;

const parentIdsCost = (rows: unknown[]) => rows.length * PARENT_INDEX_ID_COST_BYTES;

function tagPrefixReadCost({ size, stored }: { size: number; stored: number }): number {
  const wholeTag = size <= TAG_COMPRESSED_PREFIX_BYTES && stored <= TAG_COMPRESSED_PREFIX_BYTES;
  const inspectedBytes = wholeTag ? size : Math.min(size, TAG_INFLATED_HEADER_BYTES);

  return Math.max(Math.min(stored, TAG_COMPRESSED_PREFIX_BYTES), inspectedBytes);
}

function refPrefixRangeEnd(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

export class Db {
  readonly sql: Gate;
  readonly meter: Meter;
  readonly cache: PackCache;
  readonly #packs: PackReader;

  constructor(sql: Sql | Gate, meter: Meter, cache = new PackCache()) {
    this.sql = sql instanceof Gate ? sql : new Gate(sql);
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

  async #candidates(oids: string[], visible: Visible, maxInlineBytes = 0, query = CANDIDATES): Promise<CandidateRow[]> {
    if (!oids.length) return [];

    const check = Number(visible !== "stored");
    const own = visible === "stored" ? null : visible.check ?? null;
    const ids = [...new Set(oids)];
    const asked = JSON.stringify(ids);

    return this.sql.charged<CandidateRow>(this.meter, { rows: ids.length, bytes: maxInlineBytes * ids.length, used: inlineCost },
      query, Number(maxInlineBytes > 0), maxInlineBytes, check, asked, asked, check, own);
  }

  async #found(oids: string[], visible: Visible, maxInlineBytes = 0, query = CANDIDATES): Promise<SizedForCheck[]> {
    return (await this.#candidates(oids, visible, maxInlineBytes, query)).map((row) => ({
      ...this.#decodeSized(row),
      quarantined: Boolean(row.quarantined),
      unpublishedPack: row.rank === 2 ? row.pack ?? undefined : undefined,
    }));
  }

  async #body(oid: string, visible: Visible, published: boolean): Promise<GitObject | null> {
    const most = this.#sqlBytes();

    const [loose] = await this.sql.charged<{ type: ObjectType; size: number; stored: number; compressedHex: string | null }>(this.meter, { rows: 1, bytes: most, used: inlineCost },
      `SELECT type, size, length(z) AS stored, CASE WHEN max(length(z), size) <= ? THEN hex(z) END AS compressedHex FROM objects
      WHERE oid = ?${published ? " AND oid NOT IN (SELECT oid FROM quarantine)" : ""}`, most, oid);

    if (loose) {
      if (loose.compressedHex === null) this.meter.charge("bytes", inflatedCost(loose));

      return { type: loose.type, data: decompress(Buffer.from(loose.compressedHex ?? "", "hex"), loose.size) };
    }

    const [found] = await this.#candidates([oid], visible);
    const packed = found && !(published && found.quarantined) ? packedOf(found) : undefined;

    if (!found || !packed) return null;

    const [data] = await this.#packs.resolve([{ packed, size: found.size }]);

    return data ? { type: found.type, data } : null;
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

    return this.sql.charged<CandidateRow>(this.meter, { rows: ids.length, bytes: prefixesFit ? TAG_COMPRESSED_PREFIX_BYTES * oids.length : 0, used: looseTagPrefixesRead }, `SELECT oid, 'tag' AS type, size, length(z) AS stored, 0 AS quarantined, 0 AS rank,
        NULL AS pack, NULL AS at, NULL AS baseAt, NULL AS base, CASE WHEN ? THEN hex(substr(z, 1, ?)) END AS compressedHex, NULL AS pick FROM objects
        WHERE oid IN (${marks(oids.length)}) AND type = 'tag' AND oid NOT IN (SELECT oid FROM quarantine)
      UNION ALL
      SELECT j.value, 'tag', l.size, l.len, 0, 1, l.pack, l.at, l.base_at, CASE WHEN l.base IS NULL THEN NULL ELSE lower(hex(l.base)) END, NULL, min(l.pack)
        FROM ${ASKED} j JOIN located l ON l.oid = unhex(j.value) JOIN packs p ON p.id = l.pack AND p.state = 'live'
        WHERE l.type = 'tag' AND j.value NOT IN (SELECT oid FROM quarantine) AND NOT EXISTS (SELECT 1 FROM objects o WHERE o.oid = j.value)
        GROUP BY j.value`,
    Number(prefixesFit), TAG_COMPRESSED_PREFIX_BYTES, ...oids, JSON.stringify(ids));
  }

  async #readTagPrefixes(tags: CandidateRow[]): Promise<Map<string, string>> {
    if (tags.length === 0) return new Map();

    const rows = await this.sql.charged<{ oid: string; compressedHex: string }>(this.meter, { rows: tags.length, bytes: tags.reduce((n, t) => n + tagPrefixReadCost(t), 0) },
      `SELECT oid, hex(substr(z, 1, ?)) AS compressedHex FROM objects WHERE oid IN (${marks(tags.length)})`, TAG_COMPRESSED_PREFIX_BYTES, ...tags.map((t) => t.oid));

    return new Map(rows.map(({ oid, compressedHex }) => [oid, compressedHex]));
  }

  lookUp(oids: string[]): Promise<Sized[]> {
    return this.#found(oids, "stored", this.#inlineBytesPerId(oids.length));
  }

  async lookUpOfType(oids: string[], type: ObjectType): Promise<Sized[]> {
    return (await this.#found(oids, "stored", this.#inlineBytesPerId(oids.length))).filter((s) => s.type === type);
  }

  lookUpCommitsAndTags(oids: string[]): Promise<Sized[]> {
    return this.#found(oids, "stored", 0, COMMIT_AND_TAG_CANDIDATES);
  }

  lookUpForCheck(oids: string[], own?: number): Promise<SizedForCheck[]> {
    return this.#found(oids, { check: own }, this.#inlineBytesPerId(oids.length));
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

    const ids = [...new Set(oids)];
    const asked = JSON.stringify(ids);

    for (const r of await this.sql.fixed<CandidateRow>(ids.length, STORED, asked, asked)) {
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
      const [state] = await tx.sql.fixed<{ clean: number; tips: number; wanted: number }>(1, `SELECT
          EXISTS (SELECT 1 FROM meta WHERE k = 'clean' AND v = '1') AND NOT EXISTS (SELECT 1 FROM quarantine) AS clean,
          count(DISTINCT oid) AS tips, count(DISTINCT CASE WHEN oid IN (SELECT value FROM json_each(?)) THEN oid END) AS wanted FROM refs`, JSON.stringify(wants));

      if (!state?.clean || state.tips !== state.wanted) return undefined;

      const [live] = await tx.sql.fixed<{ n: number }>(1, "SELECT count(*) AS n FROM packs WHERE state = 'live'");
      const n = live?.n ?? 0;

      const packs = await tx.sql.charged<{ id: number; bytes: number; rows: number; head: string }>(this.meter, { rows: n, items: n }, `SELECT id, bytes, (SELECT count(*) FROM located WHERE pack = packs.id) AS rows,
          (SELECT hex(substr(z, 9, 4)) FROM pack_chunks c WHERE c.pack = packs.id AND c.seq = 0) AS head FROM packs WHERE state = 'live' ORDER BY id`);

      const [loose] = await tx.sql.fixed<{ n: number; last: number }>(1, "SELECT count(*) AS n, coalesce(max(rowid), 0) AS last FROM objects");

      return {
        objects: packs.reduce((n, p) => n + p.rows, loose?.n ?? 0),
        packs: packs.map((p) => ({ id: p.id, bytes: p.bytes, rows: p.rows, count: Number.parseInt(p.head, 16) })),
        lastLoose: loose?.last ?? 0,
      };
    });
  }

  storedBytes(pack: number, from: number, to: number): AsyncGenerator<Buffer> {
    return this.#packs.bytesBetween(pack, from, to);
  }

  storedEntries(list: Packed[]): Promise<Buffer[]> {
    return this.#packs.entries(list, true);
  }

  async *entryRows(pack: number): AsyncGenerator<EntryRow[]> {
    for (let after = -1; ;) {
      const rows = await this.sql.page<EntryRow>(LOCATED_PAGE_ROWS, `SELECT at, len, base_at AS baseAt,
          base_at IS NULL OR EXISTS (SELECT 1 FROM located b WHERE b.pack = l.pack AND b.at = l.base_at) AS baseStored
        FROM located l WHERE pack = ? AND at > ? ORDER BY at`, pack, after);

      if (rows.length) yield rows;

      if (rows.length < LOCATED_PAGE_ROWS) return;

      after = rows.at(-1)?.at ?? after;
    }
  }

  async *looseUpTo(last: number): AsyncGenerator<StoredObject> {
    for (let after = 0; ;) {
      const page = await this.sql.page<{ n: number; oid: string; size: number; stored: number }>(READ_BATCH_IDS,
        "SELECT rowid AS n, oid, size, length(z) AS stored FROM objects WHERE rowid > ? AND rowid <= ? ORDER BY rowid", after, last);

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

    const rows = await this.sql.charged<{ oid: string; type: ObjectType; size: number; stored: number; compressedHex: string | null }>(this.meter,
      { rows: oids.length, bytes: maxInlineBytes * oids.length, used: inlineStored },
      `SELECT oid, type, size, length(z) AS stored, CASE WHEN length(z) <= ? THEN hex(z) END AS compressedHex FROM objects WHERE oid IN (${marks(oids.length)})`,
      maxInlineBytes, ...oids);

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
      const rows = await this.sql.charged<ObjectRow>(this.meter, { rows: run.length, bytes: run.reduce((n, i) => n + cost(i), 0) }, `SELECT oid, type, size, hex(z) AS compressedHex FROM objects WHERE oid IN (${marks(run.length)})`, ...run.map((i) => i.oid));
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
      const rows = await this.sql.page<{ name: string; oid: string }>(Math.min(REF_PAGE_ROWS, this.meter.left("items") + 1),
        "SELECT name, oid FROM refs WHERE name > ? AND name < ? ORDER BY name", after, end);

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
    const [r] = await this.sql.fixed<{ oid: string }>(1, "SELECT oid FROM refs WHERE name = ?", name);

    return r?.oid ?? null;
  }

  async clashingRef(dirs: string[], name: string): Promise<string | null> {
    const childPrefix = `${name}/`;

    const [r] = await this.sql.page<{ name: string }>(1,
      "SELECT name FROM refs WHERE name IN (SELECT value FROM json_each(?)) OR (name > ? AND name < ?)", JSON.stringify(dirs), childPrefix, refPrefixRangeEnd(childPrefix));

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
        const rows = await this.sql.fixed<{ i: number; base: string }>(byEntry.length,
          "SELECT j.key AS i, lower(hex(l.oid)) AS base FROM json_each(?) j JOIN located l ON l.pack = j.value ->> 0 AND l.at = j.value ->> 1",
          JSON.stringify(byEntry.map((r) => [r.pack, r.baseAt])));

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

    const rows = await this.sql.charged<{ oid: string }>(this.meter, { rows: fit, bytes: fit * PARENT_INDEX_ID_COST_BYTES, used: parentIdsCost },
      `WITH RECURSIVE walk(oid) AS (SELECT value FROM json_each(?) UNION SELECT p.parent FROM parents p JOIN walk w ON p.oid = w.oid LIMIT ?)
       SELECT oid FROM walk WHERE oid <> ?`, JSON.stringify(oids), fit + 1, ROOT_COMMIT_PARENT);

    return rows.map((r) => r.oid);
  }

  async singleParentLine(oid: string, most: number): Promise<{ oid: string; n: number }> {
    const [end] = await this.sql.charged<{ oid: string; n: number }>(this.meter, { rows: 1, items: most, used: stepsTaken }, `WITH RECURSIVE line(oid, n) AS (SELECT ?, 0
        UNION ALL SELECT p.parent, l.n + 1 FROM line l JOIN parents p ON p.oid = l.oid
        WHERE l.n < ? AND NOT EXISTS (SELECT 1 FROM parents o WHERE o.oid = l.oid AND o.parent <> p.parent))
      SELECT oid, max(n) AS n FROM line`, oid, most);

    return end ?? { oid, n: 0 };
  }

  async commitTreeFromPrefix(oid: string): Promise<string | null> {
    const [loose] = await this.sql.charged<{ type: ObjectType; prefix: string }>(this.meter, { rows: 1, bytes: TIP_PREFIX_BYTES, used: nothing },
      "SELECT type, hex(substr(z, 1, ?)) AS prefix FROM objects WHERE oid = ?", TIP_PREFIX_BYTES, oid);

    if (loose) return loose.type === "commit" ? treeLine(Buffer.from(loose.prefix, "hex")) : null;

    const [found] = await this.#candidates([oid], "stored");
    const packed = found?.type === "commit" ? packedOf(found) : undefined;

    if (!packed) return null;

    const [entry] = await this.#packs.entries([{ ...packed, len: Math.min(packed.len, TIP_PREFIX_BYTES) }]);
    const head = entry && entryHead(entry);

    return entry && head?.code === TYPE_NUM.commit ? treeLine(entry.subarray(head.payload)) : null;
  }

  async hasTrigger(name: string): Promise<boolean> {
    return (await this.sql.fixed(1, "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?", name)).length > 0;
  }

  async *commitsAfter(after: string): AsyncGenerator<Body> {
    for (;;) {
      const page = await this.sql.page<{ oid: string }>(READ_BATCH_IDS,
        `SELECT oid FROM objects WHERE oid > ? AND type = 'commit' AND oid NOT IN (SELECT oid FROM quarantine)
         UNION SELECT lower(hex(l.oid)) FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live'
         WHERE l.oid > unhex(?) AND l.type = 'commit' AND lower(hex(l.oid)) NOT IN (SELECT oid FROM quarantine)
         ORDER BY 1`, after, after);

      const last = page.at(-1);

      if (!last) return;

      yield* this.bodies(await this.lookUpCommitsAndTags(page.map((r) => r.oid)));
      after = last.oid;
    }
  }

  async verdicts(oids: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();

    for (const part of chunks(oids, READ_BATCH_IDS)) {
      const rows = await this.sql.fixed<{ oid: string; kind: string; problem: string | null }>(2 * part.length,
        `SELECT oid, kind, problem FROM special WHERE oid IN (${marks(part.length)})`, ...part);

      for (const r of rows) out.set(`${r.oid} ${r.kind}`, r.problem);
    }

    return out;
  }

  async meta(k: string): Promise<string | null> {
    const [r] = await this.sql.fixed<{ v: string }>(1, "SELECT v FROM meta WHERE k = ?", k);

    return r?.v ?? null;
  }
}

export async function insertParentRows(sql: Gate, rows: [string, string][]): Promise<void> {
  if (rows.length) await sql.write(`INSERT OR IGNORE INTO parents (oid, parent) VALUES ${rows.map(() => "(?, ?)").join(",")}`, ...rows.flat());
}

const IN_LIVE_PACK = (oid: string) => `SELECT 1 FROM located l JOIN packs p ON p.id = l.pack AND p.state = 'live' WHERE l.oid = unhex(${oid})`;

export interface NewObject {
  o: StoredObject;
}

export class Tx extends Db {
  run(query: string, ...params: SqlValue[]): Promise<void> {
    return this.sql.write(query, ...params);
  }

  putParents(rows: [string, string][]): Promise<void> {
    return insertParentRows(this.sql, rows);
  }

  async putObjects(rows: NewObject[]): Promise<void> {
    for (const part of chunks(rows, OBJECT_INSERT_ROWS)) {
      await this.sql.write(`INSERT OR IGNORE INTO quarantine (oid) SELECT value FROM json_each(?)
        WHERE value NOT IN (SELECT oid FROM objects) AND NOT EXISTS (${IN_LIVE_PACK("value")})`, JSON.stringify(part.map((r) => r.o.oid)));

      await this.sql.write(`INSERT OR IGNORE INTO objects (oid, type, size, z) SELECT column1, column2, column3, column4 FROM (VALUES ${part.map(() => "(?, ?, ?, ?)").join(",")})
        WHERE NOT EXISTS (${IN_LIVE_PACK("column1")})`, ...part.flatMap(({ o }) => [o.oid, o.type, o.size, o.z]));
    }
  }
}
