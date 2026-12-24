import { setTimeout } from "node:timers/promises";
import { EXPORT_PIECE_BYTES, GC_ASIDE_MS, GC_TURNS, GC_TURN_PAUSE_MS, GC_TURN_WAIT_MS, GC_WAIT_MS, GC_YIELD_MS, MAX_HAVE_IDS, fileLimit, MAX_LOG_COMMITS, MAX_PATH_BYTES, MAX_REF_NAME_BYTES, STREAM_IDLE_MS } from "./limits.js";
import { type Admission, type AdmissionKind, type Release, type Tier, checkAdmissionLimits, attemptReservation, commitTiers, listedReservation, tierReservation, worstCase, tierForTrees } from "./admission.js";
import { type Attempt, type CommitInput, type CommitOptions, type Committed, FitsTierOne, OverTierOne, checkCommit, writeCommit, TreesOverTierOne } from "./commit.js";
import { type Listing, type Staged, listed, staged } from "./staged.js";
import { Db } from "./db.js";
import { BusyError, ConflictError, InputError, ReadOnlyError } from "./errors.js";
import { type ExportedFile, type PathStat, commitAt, exportedFiles, filePaths, listDir, peel, peelMany, readFile, readFiles, resolve, statPath } from "./files.js";
import { type ObjectType, type TreeEntry, isOid } from "./format/objects.js";
import { validRefName } from "./format/requests.js";
import { type GcResult, collectGarbage } from "./gc.js";
import { type Hold, Lock } from "./lock.js";
import { PackCache } from "./packs.js";
import { closeOnStreamEnd, releaseOnStreamEndOrIdle } from "./stream.js";
import { bundleHead } from "./format/bundle.js";
import { type Meter, callMeter, fetchMeter, pushMeter, readMeter, unmetered } from "./meter.js";
import { type ReceiveResult, bytesOf, receive, receiveBundle } from "./receive.js";
import { type Change, type CommitInfo, type LogOptions, blobById, commitById, diff, hasFirstParent, log, treeById } from "./history.js";
import { type Observed, type RefChange, type RefMove, type RefResult, changesOf, checkMoves, observedMoves, overBytes } from "./refs.js";
import { type Hooks, type Limits, type Log, defaultLimits, silent } from "./seams.js";
import { commonCommits } from "./select.js";
import { type SealOptions, seal } from "./seal.js";
import { type PackStream, type SendOptions, send } from "./send.js";
import { type Gate, gateOf, yielding, type LentSql } from "./sql.js";
import { META } from "./statements.js";
import {
  HEADS, type Metrics, type Settings, clearAll, fullRef, headOf, initSettings, metricsOf, migrate, readSettings, readWritable, setMeta,
} from "./storage.js";

export type GcOutcome = GcResult | { deferred: string };

export interface RepositoryOptions {
  log?: Log;
  hooks?: Hooks;
  limits?: Limits;
  admission?: Admission;
  streamIdleMs?: number;
  unpackRows?: number;
  cacheOf?: Repository;
}

async function checkNotDeleted(d: Db) {
  if ((await d.meta(META.emptied)) !== null) throw new ReadOnlyError("repository was deleted");
}

async function checkWritable(d: Db): Promise<Settings> {
  const { deleted, settings } = await readWritable(d);

  if (deleted) throw new ReadOnlyError("repository was deleted");

  if (settings.readOnly) throw new ReadOnlyError();

  return settings;
}

function checkRef(ref: string) {
  if (overBytes(ref, MAX_REF_NAME_BYTES)) throw new InputError(`${ref.slice(0, 100)}…: a ref is at most ${MAX_REF_NAME_BYTES} bytes`);
}

export function checkPath(path: string) {
  if (overBytes(path, MAX_PATH_BYTES)) throw new InputError(`${path.slice(0, 100)}…: a path is at most ${MAX_PATH_BYTES} bytes`);
}

function askedPaths(paths: string[], meter: Meter): string[] {
  const asked: string[] = [];

  for (const path of paths) {
    checkPath(path);
    meter.charge("items", 1 + path.split("/").filter(Boolean).length);
    meter.charge("bytes", Buffer.byteLength(path));
    asked.push(path);
  }

  return asked;
}

const exportPieces = (file: ExportedFile) => Math.max(1, Math.ceil(file.bytes.byteLength / EXPORT_PIECE_BYTES));

function checkOid(oid: string) {
  if (!isOid(oid)) throw new InputError(`not an object id: ${oid.slice(0, 100)}`);
}

function checkOids(oids: string[], meter: Meter) {
  for (const oid of oids) {
    meter.charge("items", 1);
    checkOid(oid);
  }
}

function firstRefusal(moves: RefMove[], observed: Observed[]): Error | null {
  for (const [i, m] of moves.entries()) {
    const o = observed[i];

    if (o === undefined) return new Error("a ref move returned no result");

    if (o.result.ok) continue;

    return o.current === m.expect ? new InputError(`${m.name}: ${o.result.reason}`) : new ConflictError(m.name, m.expect, o.current);
  }

  return null;
}

function wholeNumber(n: number, what: string, min: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new InputError(`${what} must be a whole number from ${min} to ${max}`);

  return n;
}

function branchRef(branch: string): string {
  checkRef(branch);

  const ref = fullRef(branch);

  if (!ref.startsWith(HEADS) || !validRefName(ref)) throw new InputError(`not a branch name: ${branch.slice(0, 100)}`);

  return ref;
}

interface Again {
  tier: Tier;
  reserve: number;
}

class NoTurn extends Error {}

export class Repository {
  readonly #sql: Gate;
  readonly #collectingSql: Gate;
  readonly #log: Log;
  readonly #hooks: Hooks;
  readonly limits: Limits;
  readonly admission: Admission | undefined;
  readonly #lock = new Lock();
  readonly #collecting = new Lock();
  readonly #cache: PackCache;
  readonly #sharesCache: boolean;
  readonly #idleMs: number;
  readonly #unpackRows: number;

  constructor(sql: Parameters<typeof gateOf>[0], opts: RepositoryOptions = {}) {
    this.#sql = gateOf(sql);
    this.#collectingSql = gateOf(yielding(sql, GC_YIELD_MS, GC_ASIDE_MS, () => this.#lock.shared));
    this.#log = opts.log ?? silent;
    this.#idleMs = opts.streamIdleMs ?? STREAM_IDLE_MS;
    this.#unpackRows = opts.unpackRows ?? 0;
    this.#cache = opts.cacheOf ? opts.cacheOf.#cache : new PackCache();
    this.#sharesCache = opts.cacheOf !== undefined;
    this.#hooks = opts.hooks ?? {};
    this.limits = opts.limits ?? defaultLimits;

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
    this.#lock.refuseInsideLending();

    const collecting = this.#collecting.aloneNow() ?? await this.#collecting.alone();
    const release = await this.#lock.alone();

    try {
      return await fn();
    } finally {
      release?.();
      collecting?.();
    }
  }

  async #deleting<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } finally {
      if (!this.#sharesCache) this.#cache.empty();
    }
  }

  migrate(): Promise<void> {
    return this.#shared(() => migrate(this.#unmetered()));
  }

  async init(opts: { defaultBranch: string; readOnly?: boolean; inheritedDefault?: boolean }): Promise<void> {
    if (opts.inheritedDefault === true) {
      if (!validRefName(fullRef(opts.defaultBranch))) throw new InputError("invalid inherited HEAD");
    } else {
      branchRef(opts.defaultBranch);
    }

    return this.#shared(async () => {
      const d = this.#unmetered();

      await migrate(d);
      await checkNotDeleted(d);
      await initSettings(d, { defaultBranch: opts.defaultBranch, readOnly: opts.readOnly ?? false });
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
    const results = (await this.#observedMoves(moves, "each")).map((o) => o.result);

    return { results, moved: changesOf(results) };
  }

  async #observedMoves(moves: RefMove[], landing: "each" | "all"): Promise<Observed[]> {
    checkMoves(moves, this.limits.maxRefBytes);

    const entering = this.#enter("updateRefs");
    const admit = entering && await entering;

    try {
      return await this.#request(callMeter(), (d) => d.transaction(async (tx) => {
        await checkWritable(tx);

        const observed = await observedMoves(tx, moves);
        const refused = landing === "all" ? firstRefusal(moves, observed) : null;

        if (refused !== null) throw refused;

        return observed;
      }));
    } finally {
      admit?.();
    }
  }

  branches(): Promise<Map<string, { ref: string; oid: string }>> {
    return this.#request(callMeter(), async (d) => {
      const heads = new Map<string, { ref: string; oid: string }>();

      for await (const page of d.refPages(HEADS)) for (const { name, oid } of page) heads.set(name.slice(HEADS.length), { ref: name, oid });

      return heads;
    });
  }

  createBranch(name: string, at: string): Promise<RefChange> {
    return this.#moveBranch(name, null, at);
  }

  deleteBranch(name: string, expect: string): Promise<RefChange> {
    return this.#moveBranch(name, expect, null);
  }

  moveBranch(name: string, move: { expect: string; to: string }): Promise<RefChange> {
    return this.#moveBranch(name, move.expect, move.to);
  }

  async rewind(name: string, move: { expect: string; to: string; keepAs: string }): Promise<{ kept: RefChange; moved: RefChange }> {
    const ref = branchRef(name);
    const keep = branchRef(move.keepAs);

    if (keep === ref) throw new InputError(`${ref}: the branch to keep the tip on is the branch that moves`);

    const [kept, moved] = await this.#branchMoves([{ name: keep, expect: null, to: move.expect }, { name: ref, expect: move.expect, to: move.to }]);

    if (kept === undefined || moved === undefined) throw new Error("a rewind that landed returned no change");

    return { kept, moved };
  }

  async #moveBranch(name: string, expect: string | null, to: string | null): Promise<RefChange> {
    const [change] = await this.#branchMoves([{ name: branchRef(name), expect, to }]);

    if (change === undefined) throw new Error("a move of one branch returned no result");

    return change;
  }

  async #branchMoves(moves: RefMove[]): Promise<RefChange[]> {
    return (await this.#observedMoves(moves, "all")).flatMap(({ result }) => (result.ok ? [result.change] : []));
  }

  async seal(opts: SealOptions): Promise<void> {
    const entering = opts.defaultBranchOnly ? this.#enter("gc", "clone") : undefined;
    const admit = entering && await entering;

    try {
      await this.#alone(async () => {
        await checkNotDeleted(this.#unmetered());
        await this.#deleting(() => seal(this.#sql, opts, this.#log));
      });
    } finally {
      admit?.();
    }
  }

  async read(ref: string, path: string): Promise<Uint8Array | null> {
    checkRef(ref);
    checkPath(path);

    return this.#request(readMeter(), (d) => readFile(d, ref, path));
  }

  async readMany(ref: string, paths: string[]): Promise<(Uint8Array | null)[]> {
    checkRef(ref);

    const meter = readMeter();
    const asked = askedPaths(paths, meter);

    return this.#request(meter, (d) => readFiles(d, ref, asked));
  }

  async exportFiles(ref: string, dir = ""): Promise<{ commit: string; files: AsyncGenerator<ExportedFile> }> {
    checkRef(ref);
    checkPath(dir);

    const release = await this.#lock.share();

    try {
      const walk = new Db(this.#sql, callMeter(), this.#cache);
      const { oid, commit } = await commitAt(walk, ref);
      const files = exportedFiles(walk, commit.tree, dir, () => walk.metered(readMeter()));

      return { commit: oid, files: releaseOnStreamEndOrIdle(files, release, this.#idleMs, `the files were not read for ${this.#idleMs / 1000} s; the export was aborted`, exportPieces) };
    } catch (e) {
      release();
      throw e;
    }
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

  async commit(input: CommitInput, opts: CommitOptions = {}): Promise<Committed> {
    const listing = listed(input);
    const first = await this.#attempt(listing, opts, this.admission ? listedReservation(listing, this.limits) : 0, undefined);

    if ("commit" in first) return first;

    const second = await this.#attempt(listing, opts, first.reserve, first.tier);

    if (!("commit" in second)) throw new Error("a commit's second attempt asked for a third");

    return second;
  }

  async #attempt(listing: Listing, opts: CommitOptions, reserve: number, again: Again["tier"] | undefined): Promise<Committed | Again> {
    const admission = this.admission;
    const admitted = admission?.tryEnter(reserve) ?? (admission ? await admission.enter(reserve, admission.requestWaitMs) : undefined);

    if (admitted === null) throw new BusyError(again ? `the commit's trees and contents need ${reserve} bytes of the memory budget: try again` : undefined);

    try {
      return await this.#underReservation(listing, opts, reserve, again);
    } finally {
      admitted?.();
    }
  }

  async #underReservation(listing: Listing, opts: CommitOptions, reserved: number, again: Again["tier"] | undefined): Promise<Committed | Again> {
    const c = staged(listing);

    if (c.branch !== undefined) checkRef(c.branch);

    const size = checkCommit(c, this.limits);
    const tiers = commitTiers(size, this.limits);
    const tier = again ?? tiers.one;
    const most = tiers.two;
    const fits = !this.admission || tierReservation(size, this.limits, tier) <= reserved;
    const changed = new BusyError("the commit's contents or the trees on its paths changed while it waited for admission: try again");

    if (again !== undefined && !fits) throw changed;

    try {
      return await this.#committed(c, opts, fits ? { mode: "write", tier, most } : { mode: "measure", tier: tiers.one, most });
    } catch (e) {
      if (again !== undefined && (e instanceof FitsTierOne || e instanceof OverTierOne)) throw changed;

      if (e instanceof FitsTierOne) return { tier: tiers.one, reserve: attemptReservation(size, this.limits, tiers.one) };

      if (e instanceof OverTierOne) {
        const two = e.trees ? tierForTrees(size, this.limits, e.trees, e instanceof TreesOverTierOne) : most;

        return { tier: two, reserve: attemptReservation(size, this.limits, two) };
      }

      throw e;
    }
  }

  async #committed(c: Staged, opts: CommitOptions, attempt: Attempt): Promise<Committed> {
    return this.#request(callMeter(), async (d) => {
      const { defaultBranch } = await checkWritable(d);

      if (c.branch === undefined && !headOf(defaultBranch).isBranch) {
        throw new InputError("HEAD does not name a branch; specify a branch to commit to");
      }

      const branch = branchRef(c.branch ?? defaultBranch);
      const { alongside } = opts;
      const lent = alongside && ((sql: LentSql, done: Committed) => this.#lock.lend(() => alongside(sql, done)));

      const written = await d.transaction((tx) => writeCommit(tx, branch, c, fileLimit(this.limits.maxFileBytes), this.limits.maxObjects, attempt, lent));

      if ("refused" in written) throw new InputError(written.refused);

      return written;
    });
  }

  async log(ref: string, opts: LogOptions = {}): Promise<CommitInfo[]> {
    checkRef(ref);

    const limit = wholeNumber(opts.limit ?? 20, "limit", 1, MAX_LOG_COMMITS);
    const skip = wholeNumber(opts.offset ?? 0, "offset", 0, Number.MAX_SAFE_INTEGER);
    const after = opts.after;

    if (after !== undefined) checkOid(after);

    return this.#request(callMeter(), (d) => log(d, ref, limit, skip, after));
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

    return this.#request(readMeter(), (d) => blobById(d, oid));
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
    return this.#shared(async () => {
      const d = this.#unmetered();

      const [gc] = await d.sql.fixed("gcDue");

      return Boolean(gc?.due);
    });
  }

  async gc(waitMs = GC_WAIT_MS): Promise<GcOutcome> {
    const admit = this.admission ? await this.admission.enter(worstCase("gc", this.limits), Math.min(waitMs, this.admission.gcWaitMs)) : undefined;

    if (admit === null) return { deferred: "memory budget" };

    try {
      const collecting = this.#collecting.aloneNow() ?? await this.#collecting.alone(waitMs);

      if (collecting === null) return { deferred: "another gc" };

      try {
        return await this.#deleting(() => collectGarbage(this.#collectingSql, this.#log, undefined, undefined, this.#turns(waitMs), this.#unpackRows));
      } catch (e) {
        if (e instanceof NoTurn) return { deferred: "requests under way" };

        throw e;
      } finally {
        collecting();
      }
    } finally {
      admit?.();
    }
  }

  #turns(firstWaitMs: number): Hold {
    let first = true;

    const turn = async (): Promise<Release> => {
      const release = await this.#lock.alone(first ? firstWaitMs : GC_TURN_WAIT_MS);

      if (release === null && first) throw new NoTurn();

      first = false;

      if (release !== null) return release;

      for (let tries = 1; tries < GC_TURNS; tries++) {
        await setTimeout(GC_TURN_PAUSE_MS);

        const later = await this.#lock.alone(GC_TURN_WAIT_MS);

        if (later !== null) return later;
      }

      const last = await this.#lock.alone(GC_WAIT_MS);

      if (last === null) throw new NoTurn();

      return last;
    };

    return async (work) => {
      const release = await turn();

      try {
        return await work();
      } finally {
        release();
      }
    };
  }

  clear(first: () => Promise<void> = () => Promise.resolve()): Promise<void> {
    return this.#alone(() => this.#deleting(async () => {
      await first();
      await clearAll(this.#unmetered(), (tx) => setMeta(tx, META.emptied, "1"));
    }));
  }

  metrics(): Promise<Metrics> {
    return this.#shared(() => metricsOf(this.#unmetered()));
  }
}

function withHead(head: Buffer, rest: AsyncGenerator<Buffer>): AsyncGenerator<Buffer> {
  return closeOnStreamEnd(
    async function* () {
      yield head;
      yield* rest;
    },
    async () => void (await rest.return(undefined)),
  );
}
