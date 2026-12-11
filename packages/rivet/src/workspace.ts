import {
  type Admission, ConflictError, type ExportedFile, type LogOptions, LimitError, type Limits, Repository, type Sql,
} from "grove-store";
import { RivetError, UserError, actor } from "rivetkit";
import { db } from "rivetkit/db";
import { type WireCommit, decodeWireCommit, runStoreAction, storeUserError } from "./app.js";
import { actorLog } from "./log.js";
import { retryingOverload } from "./overload.js";
import { asyncGeneratorToReadableStream } from "./repo.js";
import { checkPageCache } from "./sqlite-settings.js";
import { GC_SOON_MS, type UpkeepCtx, announce, gcAfterWrite, gcIfNeeded, runGc } from "./upkeep.js";

const MAX_PATHS_BODY_BYTES = 32 << 20;
const MAX_HEADER_BYTES = 64 << 10;
const NEWLINE = 0x0a;

const WORKSPACE_ACTION_TIMEOUT_MS = 10 * 60_000;
const RIVET_MAX_FORK_DEPTH = 16;

interface Vars {
  repo: Repository | null;
}

interface WorkspaceCtx extends UpkeepCtx {
  db: Sql;
  vars: Vars;
  key: string[];
}

export interface WorkspaceActors {
  get(key: string[]): { resolve(): Promise<string> };
  fork(actorId: string, opts: { key: string[] }): Promise<object>;
}

export async function forkWorkspace(workspaces: WorkspaceActors, from: string, to: string): Promise<void> {
  const source = await workspaces.get([from]).resolve();

  try {
    await retryingOverload(() => workspaces.fork(source, { key: [to] }));
  } catch (e) {
    if (!RivetError.isRivetError(e)) throw e;

    if (e.code === "fork_too_deep") throw new LimitError(`workspace ${from} is ${RIVET_MAX_FORK_DEPTH} forks deep, Rivet's fork depth: it can't be forked`);

    if (e.code === "duplicate_key") throw new ConflictError(`workspace ${to}`, null, await workspaces.get([to]).resolve().catch(() => null));

    throw e;
  }
}

export interface WorkspaceRequests {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

interface StoreErrorHeader {
  code: string;
  message: string;
  metadata?: unknown;
}

type Header =
  | { commit: string }
  | { path: string; mode: string; size: number }
  | { size: number | null }
  | { error: StoreErrorHeader }
  | { done: true };

const line = (header: Header) => Buffer.from(`${JSON.stringify(header)}\n`);

async function* fileFrames(bytes: Uint8Array | null): AsyncGenerator<Uint8Array> {
  yield line({ size: bytes === null ? null : bytes.byteLength });

  if (bytes !== null) yield bytes;
}

async function* framed(frames: AsyncGenerator<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    yield* frames;
    yield line({ done: true });
  } catch (e) {
    const err = storeUserError(e instanceof Error ? e : new Error(String(e)));

    if (!(err instanceof UserError)) throw err;

    yield line({ error: { code: err.code, message: err.message, metadata: err.metadata } });
  }
}

async function pathsOf(req: Request): Promise<string[]> {
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = req.body?.getReader();

  for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
    total += next.value.byteLength;

    if (total > MAX_PATHS_BODY_BYTES) {
      await reader?.cancel();
      throw new LimitError(`the paths come to over ${MAX_PATHS_BODY_BYTES >> 20} MiB, the most one readMany takes`);
    }

    parts.push(next.value);
  }

  // SAFETY: readWorkspaceFiles sends its paths as the JSON of a string array; the store checks each path as it reads it.
  return JSON.parse(Buffer.concat(parts, total).toString("utf8")) as string[];
}

type PathsRead = { paths: string[] } | { error: Error };

async function* readManyFrames(repo: Repository, ref: string, read: PathsRead): AsyncGenerator<Uint8Array> {
  if ("error" in read) throw read.error;

  for (const bytes of await repo.readMany(ref, read.paths)) yield* fileFrames(bytes);
}

async function* exportFrames(repo: Repository, ref: string, dir: string): AsyncGenerator<Uint8Array> {
  const { commit, files } = await repo.exportFiles(ref, dir);

  yield line({ commit });

  for await (const file of files) {
    yield line({ path: file.path, mode: file.mode, size: file.bytes.byteLength });
    yield file.bytes;
  }
}

async function workspaceRequest(repo: Repository, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const ref = url.searchParams.get("ref") ?? "";
  const reply = (frames: AsyncGenerator<Uint8Array>) => new Response(asyncGeneratorToReadableStream(framed(frames)));

  if (url.pathname.endsWith("/read")) return reply((async function* () { yield* fileFrames(await repo.read(ref, url.searchParams.get("path") ?? "")); })());

  if (url.pathname.endsWith("/read-many")) return reply(readManyFrames(repo, ref, await pathsOf(req).then((paths) => ({ paths }), (error: Error) => ({ error }))));

  if (url.pathname.endsWith("/export")) return reply(exportFrames(repo, ref, url.searchParams.get("dir") ?? ""));

  return new Response("not found\n", { status: 404 });
}

class Frames {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #held: Buffer = Buffer.alloc(0);

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.#reader = reader;
  }

  async #chunk(): Promise<Buffer> {
    if (this.#held.byteLength > 0) {
      const held = this.#held;

      this.#held = Buffer.alloc(0);

      return held;
    }

    const { value, done } = await this.#reader.read();

    if (done) throw new Error("the workspace's answer ended early");

    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }

  async #bytes(size: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let got = 0;

    while (got < size) {
      const chunk = await this.#chunk();
      const used = chunk.subarray(0, size - got);

      parts.push(used);
      got += used.byteLength;
      this.#held = chunk.subarray(used.byteLength);
    }

    return Buffer.concat(parts, size);
  }

  async next(): Promise<Header> {
    const parts: Buffer[] = [];
    let got = 0;

    for (;;) {
      const chunk = await this.#chunk();
      const end = chunk.indexOf(NEWLINE);
      const used = end === -1 ? chunk : chunk.subarray(0, end);

      got += used.byteLength;

      if (got > MAX_HEADER_BYTES) throw new Error(`a header of the workspace's answer is over ${MAX_HEADER_BYTES >> 10} KiB`);

      parts.push(used);

      if (end !== -1) {
        this.#held = chunk.subarray(end + 1);
        break;
      }
    }

    // SAFETY: the workspace actor writes every header with `line`, from a Header.
    const header = JSON.parse(Buffer.concat(parts, got).toString("utf8")) as Header;

    if ("error" in header) throw new UserError(header.error.message, { code: header.error.code, metadata: header.error.metadata });

    return header;
  }

  async file(): Promise<Buffer | null> {
    const header = await this.next();

    if (!("size" in header) || "path" in header) throw new Error("the workspace answered with something other than a file");

    return header.size === null ? null : this.#bytes(header.size);
  }

  async exported(): Promise<ExportedFile | null> {
    const header = await this.next();

    if ("done" in header) return null;

    if (!("path" in header)) throw new Error("the workspace answered with something other than an exported file");

    return { path: header.path, mode: header.mode, bytes: await this.#bytes(header.size) };
  }

  async done(): Promise<void> {
    if (!("done" in (await this.next()))) throw new Error("the workspace answered with more than was asked");
  }

  async close(): Promise<void> {
    await this.#reader.cancel();
  }
}

async function framesOf(answer: Promise<Response>): Promise<Frames> {
  const res = await answer;

  if (!res.ok || !res.body) throw new Error(`the workspace answered ${res.status}: ${(await res.text()).slice(0, 300)}`);

  return new Frames(res.body.getReader());
}

export async function readWorkspaceFile(workspace: WorkspaceRequests, ref: string, path: string): Promise<Buffer | null> {
  const frames = await framesOf(workspace.fetch(`/read?${new URLSearchParams({ ref, path })}`));

  try {
    const file = await frames.file();

    await frames.done();

    return file;
  } finally {
    await frames.close();
  }
}

export async function readWorkspaceFiles(workspace: WorkspaceRequests, ref: string, paths: string[]): Promise<(Buffer | null)[]> {
  const body = JSON.stringify(paths);
  const count = paths.length;
  const frames = await framesOf(workspace.fetch(`/read-many?${new URLSearchParams({ ref })}`, { method: "POST", body }));

  try {
    const files: (Buffer | null)[] = [];

    for (let i = 0; i < count; i++) files.push(await frames.file());

    await frames.done();

    return files;
  } finally {
    await frames.close();
  }
}

async function* exportedFiles(frames: Frames): AsyncGenerator<ExportedFile> {
  try {
    for (let file = await frames.exported(); file !== null; file = await frames.exported()) yield file;
  } finally {
    await frames.close();
  }
}

export async function exportWorkspaceFiles(workspace: WorkspaceRequests, ref: string, dir = ""): Promise<{ commit: string; files: AsyncGenerator<ExportedFile> }> {
  const frames = await framesOf(workspace.fetch(`/export?${new URLSearchParams({ ref, dir })}`));

  try {
    const header = await frames.next();

    if (!("commit" in header)) throw new Error("the workspace answered an export without its commit");

    return { commit: header.commit, files: exportedFiles(frames) };
  } catch (e) {
    await frames.close();
    throw e;
  }
}

export function workspaceActor(admission: Admission, limits: Limits) {
  const repoOf = (c: WorkspaceCtx): Repository => {
    c.vars.repo ??= new Repository(c.db, { log: actorLog(["workspace", ...c.key]), limits, admission });

    return c.vars.repo;
  };

  const written = async <T>(c: WorkspaceCtx, write: (repo: Repository) => Promise<T>): Promise<T> => {
    const repo = repoOf(c);

    try {
      return await write(repo);
    } finally {
      await gcAfterWrite(c, repo, actorLog(["workspace", ...c.key]));
    }
  };

  return actor({
    options: { actionTimeout: WORKSPACE_ACTION_TIMEOUT_MS },
    state: { gcAt: 0, gcDeferrals: 0 },
    createVars: (): Vars => ({ repo: null }),
    db: db({ onMigrate: (d) => new Repository(d).migrate() }),
    onCreate: (c) => new Repository(c.db).init({ defaultBranch: "main", readOnly: false }),
    onWake: async (c) => {
      checkPageCache((await c.db.nativeMetrics?.()) ?? null, actorLog(["workspace", ...c.key]));
      await gcIfNeeded(c, repoOf(c), GC_SOON_MS);
    },
    onRequest: (c, req): Promise<Response> => workspaceRequest(repoOf(c), req),
    actions: {
      commit: (c, input: WireCommit) => runStoreAction(() => written(c, async (repo) => {
        const result = await repo.commit(decodeWireCommit(input));

        announce(c, [result.moved]);

        return result;
      })),
      list: (c, ref: string, path?: string) => runStoreAction(() => repoOf(c).list(ref, path ?? "")),
      stat: (c, ref: string, path: string) => runStoreAction(() => repoOf(c).stat(ref, path)),
      filePaths: (c, ref: string, dir?: string) => runStoreAction(() => repoOf(c).filePaths(ref, dir ?? "")),
      log: (c, ref: string, opts?: LogOptions) => runStoreAction(() => repoOf(c).log(ref, opts ?? {})),
      diff: (c, from: string, to: string) => runStoreAction(() => repoOf(c).diff(from, to)),
      readCommit: (c, oid: string) => runStoreAction(() => repoOf(c).readCommit(oid)),
      branches: (c) => runStoreAction(async () => [...(await repoOf(c).branches())].map(([name, { ref, oid }]) => ({ name, ref, oid }))),
      rewind: (c, name: string, move: { expect: string; to: string; keepAs: string }) => runStoreAction(() => written(c, async (repo) => {
        const rewound = await repo.rewind(name, move);

        announce(c, [rewound.kept, rewound.moved]);

        return rewound;
      })),
      gc: (c) => runStoreAction(() => runGc(c, repoOf(c))),
    },
  });
}
