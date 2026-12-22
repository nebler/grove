import { type Admission, InputError, type Limits, NotFoundError, Repository, type Row, type Sql } from "grove-store";
import { copyRepository } from "./copy.js";
import { removeObjects } from "./remove.js";
import { type ReplaceOptions, type ReplaceResult, type Replacement, replaceEverywhere } from "./replace.js";
import { FLEET_SCHEMA, FLEET_STATISTICS, HAS_STATISTICS } from "./schema.js";
import { groupedSql } from "./group.js";
import { scopedSql } from "./scope.js";

const UNPACK_ROWS = 2_000;
const REPOS_KEPT = 64;

export interface FleetOptions {
  admission?: Admission;
  limits?: Limits;
}

export interface FleetMetrics {
  repos: number;
  objectsHeld: number;
  objectsStored: number;
  databaseBytes: number;
}

async function repoId(sql: Sql, name: string): Promise<number> {
  const [row] = await sql.execute<{ id: number }>("SELECT id FROM fleet_repos WHERE name = ?", name);

  if (!row) throw new NotFoundError(`no repository is named ${name.slice(0, 100)}`);

  return row.id;
}

async function insertRepo(tx: Sql, name: string): Promise<number> {
  const [taken] = await tx.execute("SELECT 1 AS n FROM fleet_repos WHERE name = ?", name);

  if (taken) throw new InputError(`a repository is named ${name.slice(0, 100)} already`);

  await tx.execute("INSERT INTO fleet_repos (name) VALUES (?)", name);

  return repoId(tx, name);
}

export class Fleet {
  readonly #plain: Sql;
  readonly #sql: Sql;
  readonly #options: FleetOptions;
  readonly #cacheOf: Repository;
  readonly #recent = new Map<string, Repository>();
  readonly #alive = new Map<string, WeakRef<Sql>>();
  readonly #removed = new Set<number>();
  readonly #reachedBy = new WeakMap<Sql, Repository>();

  constructor(sql: Sql, options: FleetOptions = {}) {
    this.#plain = sql;
    this.#sql = groupedSql(sql);
    this.#options = options;
    this.#cacheOf = new Repository(this.#sql);
  }

  async migrate(): Promise<void> {
    for (const statement of FLEET_SCHEMA) await this.#sql.execute(statement);

    const [known] = await this.#sql.execute<{ n: number }>(HAS_STATISTICS);

    if (known?.n === 0) for (const statement of FLEET_STATISTICS) await this.#sql.execute(statement);
  }

  async create(name: string): Promise<Repository> {
    await this.#sql.transaction(async (tx) => {
      const id = await insertRepo(tx, name);

      await new Repository(scopedSql(tx, id, undefined, true)).init({ defaultBranch: "main" });
    });

    return this.repository(name);
  }

  async fork(source: string, name: string): Promise<Repository> {
    const from = await this.repository(source);

    const [packed] = await this.#sql.execute("SELECT 1 AS n FROM fleet_packs k JOIN fleet_repos r ON r.id = k.repo WHERE r.name = ? AND k.state = 'live' LIMIT 1", source);

    if (packed) await from.gc();

    await this.#plain.transaction(async (tx) => {
      const id = await repoId(tx, source);

      await copyRepository(tx, id, await insertRepo(tx, name));
    });

    return this.repository(name);
  }

  async repository(name: string): Promise<Repository> {
    const known = this.#kept(name);

    if (known) return known;

    const id = await repoId(this.#sql, name);
    const raced = this.#kept(name);

    if (raced) return raced;

    const sql = scopedSql(this.#sql, id, this.#removed);
    const repo = new Repository(sql, { ...this.#options, unpackRows: UNPACK_ROWS, cacheOf: this.#cacheOf });

    this.#reachedBy.set(sql, repo);
    this.#alive.set(name, new WeakRef(sql));

    return this.#keep(name, repo);
  }

  #kept(name: string): Repository | undefined {
    const sql = this.#alive.get(name)?.deref();
    const repo = sql && this.#reachedBy.get(sql);

    return repo && this.#keep(name, repo);
  }

  #keep(name: string, repo: Repository): Repository {
    this.#recent.delete(name);
    this.#recent.set(name, repo);

    const [oldest] = this.#recent.keys();

    if (this.#recent.size > REPOS_KEPT && oldest !== undefined) this.#recent.delete(oldest);

    if (this.#alive.size > 2 * REPOS_KEPT) for (const [n, sql] of this.#alive) if (!sql.deref()) this.#alive.delete(n);

    return repo;
  }

  async remove(name: string): Promise<void> {
    const repo = await this.repository(name);
    const id = await repoId(this.#sql, name);

    await repo.clear(async () => {
      if (this.#removed.has(id)) throw new NotFoundError("the repository was removed");

      await removeObjects(this.#plain, id);
    });

    try {
      await this.#plain.transaction(async (tx) => {
        await tx.execute("DELETE FROM fleet_meta WHERE repo = ?", id);
        await tx.execute("DELETE FROM fleet_repos WHERE id = ?", id);
        this.#removed.add(id);
      });
    } catch (e) {
      this.#removed.delete(id);
      throw e;
    }

    this.#recent.delete(name);
    this.#alive.delete(name);
  }

  async everHeld(oid: string): Promise<string[]> {
    const rows = await this.#sql.execute<{ name: string }>(
      `SELECT r.name FROM fleet_pool p JOIN fleet_held h ON h.obj = p.id JOIN fleet_repos r ON r.id = h.repo WHERE p.oid = ?1
        UNION SELECT r.name FROM fleet_packs k JOIN fleet_located l ON l.repo = k.repo AND l.oid = unhex(?1) JOIN fleet_repos r ON r.id = k.repo WHERE k.state = 'live' ORDER BY 1`,
      oid,
    );

    return rows.map((r) => r.name);
  }

  async replaceEverywhere(replacement: Replacement, options: ReplaceOptions = {}): Promise<ReplaceResult> {
    return replaceEverywhere(await this.everHeld(replacement.oid), (name) => this.repository(name), replacement, options);
  }

  async metrics(): Promise<FleetMetrics> {
    const one = async (text: string) => Number((await this.#sql.execute<Row>(text))[0]?.n ?? 0);

    return {
      repos: await one("SELECT count(*) AS n FROM fleet_repos"),
      objectsHeld: await one("SELECT count(*) AS n FROM fleet_held"),
      objectsStored: await one("SELECT count(*) AS n FROM fleet_pool"),
      databaseBytes: await one("SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS n"),
    };
  }
}
