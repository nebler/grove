import {
  type Admission, type CommitInput, type Hooks, LimitError, type Limits, type Log, type LogOptions, type RefChange, type RefMove, Repository, type Sql,
} from "grove-store";
import { base64 } from "./encoding.js";
import { type UpkeepCtx, announce, gcAfterWrite, runGc } from "./upkeep.js";

export interface StoreCtx extends UpkeepCtx {
  db: Sql;
  vars: { repo: Repository | null };
  key: string[];
}

interface StoreSpec<C, I> {
  admission: Admission;
  limits: Limits;
  logOf(c: C): Log;
  hooksOf?(c: C, log: Log): Hooks;
  run<T>(fn: () => Promise<T>): Promise<T>;
  commitInput(input: I): CommitInput;
  refMoves(moves: RefMove[]): RefMove[];
}

const MAX_RESULT_BYTES = 12 << 20;

function carried<T>(result: T): T {
  let bytes = 2;

  for (const part of Array.isArray(result) ? result : [result]) {
    bytes += Buffer.byteLength(JSON.stringify(part)) + 1;

    if (bytes > MAX_RESULT_BYTES) throw new LimitError(`the answer comes to over ${MAX_RESULT_BYTES >> 20} MiB, the most one RivetKit action's result carries: ask for less`);
  }

  return result;
}

export function carriedBase64(bytes: Uint8Array, maxResultBytes = MAX_RESULT_BYTES): string {
  if (2 + 4 * Math.ceil(bytes.byteLength / 3) > maxResultBytes) throw new LimitError(`the file comes to over ${maxResultBytes >> 20} MiB as base64, the most one RivetKit action's result carries: ask for less`);

  return base64(bytes);
}

export async function carriedEncoded(read: Promise<Uint8Array | null>, maxResultBytes = MAX_RESULT_BYTES): Promise<string | null> {
  const bytes = await read;

  return bytes && carriedBase64(bytes, maxResultBytes);
}

export function storeActions<C extends StoreCtx, I>(spec: StoreSpec<C, I>) {
  const { run } = spec;

  const runCarried = <T>(answer: () => Promise<T>) => run(async () => carried(await answer()));

  const repoOf = (c: C): Repository => {
    if (c.vars.repo === null) {
      const log = spec.logOf(c);

      c.vars.repo = new Repository(c.db, { log, limits: spec.limits, admission: spec.admission, hooks: spec.hooksOf?.(c, log) ?? {} });
    }

    return c.vars.repo;
  };

  const written = async <T>(c: C, write: (repo: Repository) => Promise<T>): Promise<T> => {
    const repo = repoOf(c);

    try {
      return await write(repo);
    } finally {
      await gcAfterWrite(c, repo, spec.logOf(c));
    }
  };

  const announced = <T>(c: C, write: (repo: Repository) => Promise<T>, moved: (result: T) => RefChange[]) => run(() => written(c, async (repo) => {
    const result = await write(repo);

    announce(c, moved(result));

    return result;
  }));

  return {
    repoOf,
    announced,
    runCarried,
    commit: (c: C, input: I) => announced(c, (repo) => repo.commit(spec.commitInput(input)), (result) => [result.moved]),
    updateRefs: (c: C, moves: RefMove[]) => announced(c, (repo) => repo.updateRefs(spec.refMoves(moves)), (result) => result.moved),
    rewind: (c: C, name: string, move: { expect: string; to: string; keepAs: string }) => announced(c, (repo) => repo.rewind(name, move), (rewound) => [rewound.kept, rewound.moved]),
    list: (c: C, ref: string, path?: string) => runCarried(() => repoOf(c).list(ref, path ?? "")),
    stat: (c: C, ref: string, path: string) => run(() => repoOf(c).stat(ref, path)),
    log: (c: C, ref: string, opts?: LogOptions) => runCarried(() => repoOf(c).log(ref, opts ?? {})),
    diff: (c: C, from: string, to: string) => runCarried(() => repoOf(c).diff(from, to)),
    readCommit: (c: C, oid: string) => runCarried(() => repoOf(c).readCommit(oid)),
    branches: (c: C) => runCarried(async () => [...(await repoOf(c).branches())].map(([name, { ref, oid }]) => ({ name, ref, oid }))),
    gc: (c: C) => run(() => runGc(c, repoOf(c))),
  };
}
