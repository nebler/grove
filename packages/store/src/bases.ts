import { BASES_AHEAD_BYTES, CHAIN_BYTES, CHAIN_PACKS, CHAIN_STEPS, PUSH_WHOLE_BASE_BYTES, READ_BATCH_IDS, WHOLE_BASE_BATCH_BYTES, WHOLE_BASE_ROWS } from "./limits.js";
import type { Db, GitObject, Sized } from "./db.js";
import type { Upcoming } from "./format/ingest.js";
import { compress } from "./format/zlib.js";
import { Allowance, KeptMap } from "./kept.js";
import { type Chain, chainOf } from "./packs.js";

const isDeep = ({ steps, packs, bytes }: Chain) => steps >= CHAIN_STEPS || packs >= CHAIN_PACKS || bytes >= CHAIN_BYTES;

const found = () => new KeptMap<string, Sized | null>(new Allowance(READ_BATCH_IDS, `over ${READ_BATCH_IDS} bases looked up at once`), () => 1);

const held = () => new KeptMap<string, GitObject>(new Allowance(BASES_AHEAD_BYTES, "over the bases held ahead"), (_, o) => o.data.length);

export class Bases {
  readonly #d: Db;
  readonly #kept = new Set<string>();
  #found = found();
  #ready = held();
  #rows: [string, number, Uint8Array][] = [];
  #held = 0;
  #left = PUSH_WHOLE_BASE_BYTES;

  constructor(d: Db) {
    this.#d = d;
  }

  async read(oid: string, upcoming: Upcoming): Promise<GitObject | null> {
    const base = await this.#base(oid, upcoming);

    if (base && isDeep(chainOf(base.data)) && base.data.length <= this.#left && !this.#kept.has(oid)) await this.#keep(oid, base.data);

    return base;
  }

  async #base(oid: string, upcoming: Upcoming): Promise<GitObject | null> {
    const ready = this.#ready.get(oid);

    if (ready) {
      this.#ready.evict(oid);

      return ready;
    }

    if (!this.#found.has(oid)) await this.#lookUp([...new Set([oid, ...upcoming()])].slice(0, READ_BATCH_IDS));

    return this.#readFrom(oid);
  }

  async #lookUp(oids: string[]) {
    const byId = new Map((await this.#d.lookUpPublished(oids)).map((s) => [s.oid, s]));

    this.#found = found();

    for (const oid of oids) this.#found.add(oid, byId.get(oid) ?? null);
  }

  async #readFrom(oid: string): Promise<GitObject | null> {
    const first = this.#found.get(oid);

    if (!first) return null;

    const run = [first];
    let bytes = 0;

    for (const s of this.#found.values()) {
      if (s === null || s === first || bytes + s.size > BASES_AHEAD_BYTES) continue;

      run.push(s);
      bytes += s.size;
    }

    this.#ready = held();

    let base: GitObject | null = null;

    for await (const o of this.#d.bodies(run)) {
      if (o.oid === oid) base = { type: o.type, data: o.data };
      else this.#ready.add(o.oid, { type: o.type, data: o.data });
    }

    for (const s of run) this.#found.evict(s.oid);

    return base;
  }

  async #keep(oid: string, data: Buffer): Promise<void> {
    const z = compress(data);

    this.#kept.add(oid);
    this.#left -= data.length;
    this.#rows.push([oid, data.length, z]);
    this.#held += z.length;

    if (this.#held >= WHOLE_BASE_BATCH_BYTES || this.#rows.length === WHOLE_BASE_ROWS) await this.flush();
  }

  async flush(): Promise<void> {
    if (!this.#rows.length) return;

    const rows = this.#rows;

    this.#rows = [];
    this.#held = 0;
    await this.#d.transaction((tx) => tx.sql.write("keepWholeBases", rows));
  }
}
