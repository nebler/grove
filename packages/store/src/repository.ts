import { GC_WAIT_MS, MAX_HAVE_IDS, fileLimit, MAX_LOG_COMMITS, MAX_PATH_BYTES, MAX_REF_NAME_BYTES, STREAM_IDLE_MS } from "./limits.js";
import { type Admission, type AdmissionKind, type Release, type Tier, checkAdmissionLimits, commitTiers, listedReservation, tierReservation, worstCase } from "./admission.js";
import { type CommitInput, type CommitSize, FitsTierOne, OverTierOne, checkCommit, writeCommit } from "./commit.js";
import { type Listing, type Staged, listed, staged } from "./staged.js";
import { Db } from "./db.js";
import { BusyError, InputError, ReadOnlyError } from "./errors.js";
import { type PathStat, filePaths, listDir, peel, peelMany, readFile, resolve, statPath } from "./files.js";
import { type ObjectType, type TreeEntry, isOid } from "./format/objects.js";
import { validRefName } from "./format/requests.js";
import { type GcResult, collectGarbage } from "./gc.js";
import { Lock } from "./lock.js";
import { PackCache } from "./packs.js";
import { joinDue } from "./repack.js";
import { closeOnStreamEnd, releaseOnStreamEndOrIdle } from "./stream.js";
import { bundleHead } from "./format/bundle.js";
import { type Meter, callMeter, fetchMeter, pushMeter, readMeter, unmetered } from "./meter.js";
import { type ReceiveResult, bytesOf, receive, receiveBundle } from "./receive.js";
import { type Change, type CommitInfo, blobById, commitById, diff, hasFirstParent, log, treeById } from "./history.js";
import { type RefChange, type RefMove, type RefResult, changesOf, checkMoves, moveRefs, overBytes } from "./refs.js";
import { type Hooks, type Limits, type Log, silent, unlimited } from "./seams.js";
import { commonCommits } from "./select.js";
import { type SealOptions, seal } from "./seal.js";
import { type PackStream, type SendOptions, send } from "./send.js";
import type { Sql } from "./sql.js";
import {
  type Metrics, type Settings, clearAll, fullRef, initSettings, metricsOf, migrate, readSettings, setMeta,
} from "./storage.js";

export type GcOutcome = GcResult | { deferred: string };

export interface RepositoryOptions {
  log?: Log;
  hooks?: Hooks;
  limits?: Limits;
  admission?: Admission;
  streamIdleMs?: number;
}

async function checkNotDeleted(d: Db) {
  if ((await d.meta("emptied")) !== null) throw new ReadOnlyError("repository was deleted");
}

async function checkWritable(d: Db): Promise<Settings> {
  await checkNotDeleted(d);

  const s = await readSettings(d);

  if (s.readOnly) throw new ReadOnlyError();

  return s;
}

function checkRef(ref: string) {
  if (overBytes(ref, MAX_REF_NAME_BYTES)) throw new InputError(`${ref.slice(0, 100)}…: a ref is at most ${MAX_REF_NAME_BYTES} bytes`);
}

function checkPath(path: string) {
  if (overBytes(path, MAX_PATH_BYTES)) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);
}

function checkOid(oid: string) {
  if (!isOid(oid)) throw new InputError(`not an object id: ${oid.slice(0, 100)}`);
}

function checkOids(oids: string[], meter: Meter) {
  for (const oid of oids) {
    meter.charge("items", 1);
    checkOid(oid);
  }
}

function wholeNumber(n: number, what: string, min: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new InputError(`${what} must be a whole number from ${min} to ${max}`);

  return n;
}

function branchRef(branch: string): string {
  const ref = fullRef(branch);

  if (!ref.startsWith("refs/heads/") || !validRefName(ref)) throw new InputError(`not a branch name: ${branch.slice(0, 100)}`);

  return ref;
}

interface Taken {
  c: Staged;
  size: CommitSize;
}

export class Repository {
  readonly #sql: Sql;
  readonly #log: Log;
  readonly #hooks: Hooks;
  readonly limits: Limits;
  readonly admission: Admission | undefined;
  readonly #lock = new Lock();
  readonly #cache = new PackCache();
  readonly #idleMs: number;

  constructor(sql: Sql, opts: RepositoryOptions = {}) {
    this.#sql = sql;
    this.#log = opts.log ?? silent;
    this.#idleMs = opts.streamIdleMs ?? STREAM_IDLE_MS;
    this.#hooks = opts.hooks ?? {};
    this.limits = opts.limits ?? unlimited;

    if (opts.admission) checkAdmissionLimits(this.limits);

    this.admission = opts.admission;
  }

  #enter(kind: AdmissionKind, wait: "request" | "clone" = "request"): Promise<Release> | undefined {
    const admission = this.admission;

    if (!admission) return undefined;

    const waitMs = wait === "clone" ? admission.cloneWaitMs : admission.requestWaitMs;

    return admission.enter(worstCase(kind, this.limits), waitMs).then((release) => {
      if (release === null) throw new BusyError();

      return release;
    });
  }

  async #shared<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.#lock.share();

    try {
      return await fn();
    } finally {
      release();
    }
  }

  #request<T>(meter: Meter, fn: (d: Db) => Promise<T>): Promise<T> {
    return this.#shared(() => fn(new Db(this.#sql, meter, this.#cache)));
  }

  #unmetered(): Db {
    return new Db(this.#sql, unmetered(), this.#cache);
  }

  async #alone<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.#lock.alone();

    try {
      return await fn();
    } finally {
      release?.();
    }
  }

  migrate(): Promise<void> {
    return this.#shared(() => migrate(this.#sql));
  }

  async init(opts: { defaultBranch: string; readOnly?: boolean; inheritedDefault?: boolean }): Promise<void> {
    if (opts.inheritedDefault === true) {
      if (!validRefName(fullRef(opts.defaultBranch))) throw new InputError("invalid inherited HEAD");
    } else {
      branchRef(opts.defaultBranch);
    }

    return this.#shared(async () => {
      const d = this.#unmetered();

      await migrate(this.#sql);
      await checkNotDeleted(d);
      await initSettings(this.#sql, { defaultBranch: opts.defaultBranch, readOnly: opts.readOnly ?? false });
    });
  }

  settings(): Promise<Settings> {
    return this.#shared(() => readSettings(this.#unmetered()));
  }

  refs(meter: Meter = callMeter()): Promise<Map<string, string>> {
    return this.#request(meter, (d) => d.refs());
  }

  async resolve(ref: string): Promise<string | null> {
    checkRef(ref);

    return this.#request(callMeter(), (d) => resolve(d, ref));
  }

  async updateRefs(moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }> {
    checkMoves(moves, this.limits.maxRefBytes);

    const entering = this.#enter("updateRefs");
    const admit = entering && await entering;

    try {
      return await this.#request(callMeter(), async (d) => {
        const results = await d.transaction(async (tx) => {
          await checkWritable(tx);

          return moveRefs(tx, moves);
        });

        return { results, moved: changesOf(results) };
      });
    } finally {
      admit?.();
    }
  }

  async seal(opts: SealOptions): Promise<void> {
    const entering = opts.defaultBranchOnly ? this.#enter("gc", "clone") : undefined;
    const admit = entering && await entering;

    try {
      await this.#alone(async () => {
        await checkNotDeleted(this.#unmetered());
        await seal(this.#sql, opts, this.#log);
      });
    } finally {
      admit?.();
    }
  }

  async read(ref: string, path: string): Promise<Uint8Array | null> {
    checkRef(ref);
    checkPath(path);

    return copied(await this.#request(readMeter(), (d) => readFile(d, ref, path)));
  }

  async stat(ref: string, path: string): Promise<PathStat | null> {
    checkRef(ref);
    checkPath(path);

    return this.#request(callMeter(), (d) => statPath(d, ref, path));
  }

  async list(ref: string, path: string): Promise<TreeEntry[]> {
    checkRef(ref);
    checkPath(path);

    return this.#request(callMeter(), (d) => listDir(d, ref, path));
  }

  filePaths(ref: string, dir = ""): Promise<string[]> {
    checkRef(ref);
    checkPath(dir);

    return this.#request(callMeter(), (d) => filePaths(d, ref, dir));
  }

  async commit(input: CommitInput): Promise<{ commit: string; moved: RefChange }> {
    const listing = listed(input);
    const admission = this.admission;
    const reserved = admission ? listedReservation(listing, this.limits) : 0;
    let admitted = admission?.tryEnter(reserved);

    if (admission && admitted === null) admitted = await admission.enter(reserved, admission.requestWaitMs);

    if (admitted === null) throw new BusyError();

    let taken: Taken;

    try {
      taken = this.#taken(listing);
    } catch (e) {
      admitted?.();
      throw e;
    }

    const { c, size } = taken;
    const [first, second] = commitTiers(size, this.limits);
    const fits = !admission || tierReservation(size, this.limits, first) <= reserved;
    let then = second;

    try {
      return await this.#committed(c, { ...first, writes: fits });
    } catch (e) {
      if (e instanceof FitsTierOne) then = first;
      else if (!(e instanceof OverTierOne)) throw e;
    } finally {
      admitted?.();
    }

    return this.#retried(c, size, then);
  }

  #taken(listing: Listing): Taken {
    const c = staged(listing);

    if (c.branch !== undefined) checkRef(c.branch);

    return { c, size: checkCommit(c, this.limits) };
  }

  async #retried(c: Staged, size: CommitSize, tier: Tier): Promise<{ commit: string; moved: RefChange }> {
    const reserved = this.admission && tierReservation(size, this.limits, tier);
    const admitted = this.admission && reserved !== undefined ? await this.admission.enter(reserved, this.admission.requestWaitMs) : undefined;

    if (admitted === null) throw new BusyError(`the commit's trees and contents need ${reserved} bytes of the memory budget: try again`);

    try {
      return await this.#committed(c, tier);
    } catch (e) {
      if (e instanceof OverTierOne) throw new BusyError("the trees on the commit's paths changed while it was admitted: try again");

      throw e;
    } finally {
      admitted?.();
    }
  }

  async #committed(c: Staged, tier: Tier): Promise<{ commit: string; moved: RefChange }> {
    return this.#request(callMeter(), async (d) => {
      const { defaultBranch } = await checkWritable(d);

      if (c.branch === undefined && !fullRef(defaultBranch).startsWith("refs/heads/")) {
        throw new InputError("HEAD does not name a branch; specify a branch to commit to");
      }

      const branch = branchRef(c.branch ?? defaultBranch);

      const written = await d.transaction((tx) => writeCommit(tx, branch, c, fileLimit(this.limits.maxFileBytes), this.limits.maxObjects, tier));

      if ("refused" in written) throw new InputError(written.refused);

      return written;
    });
  }

  async log(ref: string, opts: { limit?: number; offset?: number } = {}): Promise<CommitInfo[]> {
    checkRef(ref);

    const limit = wholeNumber(opts.limit ?? 20, "limit", 1, MAX_LOG_COMMITS);
    const skip = wholeNumber(opts.offset ?? 0, "offset", 0, Number.MAX_SAFE_INTEGER);

    return this.#request(callMeter(), (d) => log(d, ref, limit, skip));
  }

  hasFirstParent(ref: string, oid: string, limit: number): Promise<boolean> {
    checkRef(ref);
    wholeNumber(limit, "limit", 1, Number.MAX_SAFE_INTEGER);

    if (!isOid(oid)) return Promise.resolve(false);

    return this.#request(callMeter(), (d) => hasFirstParent(d, ref, oid, limit));
  }

  async diff(from: string, to: string): Promise<Change[]> {
    checkRef(from);
    checkRef(to);

    return this.#request(callMeter(), (d) => diff(d, from, to));
  }

  async readCommit(oid: string): Promise<CommitInfo | null> {
    checkOid(oid);

    return this.#request(readMeter(), (d) => commitById(d, oid));
  }

  async readTree(oid: string): Promise<TreeEntry[] | null> {
    checkOid(oid);

    return this.#request(readMeter(), (d) => treeById(d, oid));
  }

  async readBlob(oid: string): Promise<Uint8Array | null> {
    checkOid(oid);

    return copied(await this.#request(readMeter(), (d) => blobById(d, oid)));
  }

  async typeOf(oid: string): Promise<ObjectType | null> {
    checkOid(oid);

    return this.#request(callMeter(), (d) => d.publishedType(oid));
  }

  async peel(oid: string, meter: Meter = callMeter()): Promise<string | null> {
    checkOid(oid);

    return this.#request(meter, (d) => peel(d, oid));
  }

  peelMany(oids: string[], meter: Meter): Promise<Map<string, string>> {
    for (const oid of oids) checkOid(oid);

    return this.#request(meter, (d) => peelMany(d, oids));
  }

  async have(oids: string[], meter: Meter = fetchMeter()): Promise<string[]> {
    const asked = new Set<string>();

    for (const oid of oids) {
      if (asked.size === MAX_HAVE_IDS) break;

      checkOids([oid], meter);
      asked.add(oid);
    }

    return this.#request(meter, (d) => commonCommits(d, [...asked]));
  }

  async send(want: string[], common: string[], opts: SendOptions, meter: Meter = fetchMeter(), admitted?: Release): Promise<PackStream> {
    let admit = admitted;

    try {
      checkOids(want, meter);
      checkOids(common, meter);
      const entering = admit ? undefined : this.#enter("fetch");

      if (entering) admit = await entering;

      const release = await this.#lock.share();

      try {
        const pack = await send(new Db(this.#sql, meter, this.#cache), this.#log, want, common, opts);
        const free = admit;
        const releaseStream = free ? () => { release(); free(); } : release;

        return { ...pack, chunks: releaseOnStreamEndOrIdle(pack.chunks, releaseStream, this.#idleMs) };
      } catch (e) {
        release();
        throw e;
      }
    } catch (e) {
      admit?.();
      throw e;
    }
  }

  async bundle(): Promise<AsyncGenerator<Buffer>> {
    const entering = this.#enter("fetch", "clone");
    const admit = entering && await entering;

    try {
      const release = await this.#lock.share();

      try {
        const d = new Db(this.#sql, fetchMeter(), this.#cache);
        const refs = await d.refs();
        const head = bundleHead(refs);
        const pack = await send(d, this.#log, [...new Set(refs.values())], [], { ofs: true, thin: false });
        const releaseStream = admit ? () => { release(); admit(); } : release;

        return releaseOnStreamEndOrIdle(withHead(head, pack.chunks), releaseStream, this.#idleMs);
      } catch (e) {
        release();
        throw e;
      }
    } catch (e) {
      admit?.();
      throw e;
    }
  }

  async unbundle(bundle: AsyncIterable<Uint8Array>, admitted?: Release): Promise<RefChange[]> {
    const entering = admitted ? undefined : this.#enter("unbundle", "clone");
    const admit = entering ? await entering : admitted;

    try {
      return await this.#request(pushMeter(this.limits.maxPushInflatedBytes), async (d) => {
        await checkWritable(d);

        return receiveBundle(d, { log: this.#log, hooks: this.#hooks, limits: this.limits }, bundle);
      });
    } finally {
      admit?.();
    }
  }

  async receive(pack: Uint8Array | AsyncIterable<Uint8Array>, moves: RefMove[], meter: Meter = pushMeter(this.limits.maxPushInflatedBytes)): Promise<ReceiveResult> {
    checkMoves(moves, this.limits.maxRefBytes);

    return this.#request(meter, async (d) => {
      await checkWritable(d);

      return receive(d, { log: this.#log, hooks: this.#hooks, limits: this.limits }, pack instanceof Uint8Array ? bytesOf(pack) : pack, moves);
    });
  }

  needsGc(): Promise<boolean> {
    return this.#shared(async () =>
      (await this.#unmetered().meta("clean")) === null || (await this.#unmetered().meta("gcNeeded")) !== null
      || (await this.#sql.execute("SELECT 1 FROM quarantine LIMIT 1")).length > 0
      || (await this.#sql.execute("SELECT 1 FROM packs WHERE state <> 'live' LIMIT 1")).length > 0 || (await joinDue(this.#sql)));
  }

  async gc(waitMs = GC_WAIT_MS): Promise<GcOutcome> {
    const admit = this.admission ? await this.admission.enter(worstCase("gc", this.limits), Math.min(waitMs, this.admission.gcWaitMs)) : undefined;

    if (admit === null) return { deferred: "memory budget" };

    try {
      const release = await this.#lock.alone(waitMs);

      if (release === null) return { deferred: "requests under way" };

      try {
        return await collectGarbage(this.#sql, this.#log);
      } finally {
        release();
      }
    } finally {
      admit?.();
    }
  }

  clear(): Promise<void> {
    return this.#alone(() => clearAll(this.#unmetered(), (tx) => setMeta(tx, "emptied", "1")));
  }

  metrics(): Promise<Metrics> {
    return this.#shared(() => metricsOf(this.#sql));
  }
}

const copied = (data: Uint8Array | null) => (data === null ? null : Buffer.from(data));

function withHead(head: Buffer, rest: AsyncGenerator<Buffer>): AsyncGenerator<Buffer> {
  return closeOnStreamEnd(
    async function* () {
      yield head;
      yield* rest;
    },
    async () => void (await rest.return(undefined)),
  );
}
