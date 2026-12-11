import { ERROR_TEXT_LIMIT, type ExportedFile, InputError, MAX_READ_PATHS, closeOnStreamEnd } from "grove-store";
import type { ActorHandle } from "rivetkit/client";
import { storeErrorOf, unwrapStoreError } from "./errors.js";
import { type WireCommit, sendableCommit } from "./wire-commit.js";
import type { workspaceActor } from "./workspace.js";
import { type Header, MAX_PATHS_BODY_BYTES, PATH_END, pathsTooLarge, tooManyPaths } from "./workspace-frames.js";

const MAX_HEADER_BYTES = 64 << 10;
const NEWLINE = 0x0a;

interface WorkspaceRequests {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

type WorkspaceDefinition = ReturnType<typeof workspaceActor>;

type WorkspaceActionName = keyof NonNullable<WorkspaceDefinition["config"]["actions"]>;

export type WorkspaceHandle = Pick<ActorHandle<WorkspaceDefinition>, WorkspaceActionName> & WorkspaceRequests;

const unwrapped = <A extends unknown[], T>(action: (...args: A) => Promise<T>) => (...args: A) => unwrapStoreError(action(...args));

export function workspaceClient(handle: WorkspaceHandle) {
  return {
    commit: async (commit: WireCommit) => unwrapStoreError(handle.commit(sendableCommit(commit))),
    list: unwrapped(handle.list),
    stat: unwrapped(handle.stat),
    filePaths: unwrapped(handle.filePaths),
    log: unwrapped(handle.log),
    diff: unwrapped(handle.diff),
    readCommit: unwrapped(handle.readCommit),
    branches: unwrapped(handle.branches),
    createBranch: unwrapped(handle.createBranch),
    moveBranch: unwrapped(handle.moveBranch),
    deleteBranch: unwrapped(handle.deleteBranch),
    rewind: unwrapped(handle.rewind),
    gc: unwrapped(handle.gc),
    readToken: unwrapped(handle.readToken),
    read: (ref: string, path: string) => readFile(handle, ref, path),
    readMany: (ref: string, paths: string[]) => readFiles(handle, ref, paths),
    exportFiles: (ref: string, dir = "") => exportFiles(handle, ref, dir),
  };
}

export type WorkspaceClient = ReturnType<typeof workspaceClient>;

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

    if ("error" in header) throw storeErrorOf(header.error) ?? new Error(`${header.error.code}: ${header.error.message}`);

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

  if (!res.ok || !res.body) throw new Error(`the workspace answered ${res.status}: ${(await res.text()).slice(0, ERROR_TEXT_LIMIT)}`);

  return new Frames(res.body.getReader());
}

async function readFile(workspace: WorkspaceRequests, ref: string, path: string): Promise<Buffer | null> {
  const frames = await framesOf(workspace.fetch(`/read?${new URLSearchParams({ ref, path })}`));

  try {
    const file = await frames.file();

    await frames.done();

    return file;
  } finally {
    await frames.close();
  }
}

async function readFiles(workspace: WorkspaceRequests, ref: string, paths: string[]): Promise<(Buffer | null)[]> {
  if (paths.length > MAX_READ_PATHS) throw tooManyPaths();

  let bytes = paths.length;

  for (const path of paths) {
    if (path.includes(PATH_END)) throw new InputError("a path can't hold NUL");

    bytes += Buffer.byteLength(path);

    if (bytes > MAX_PATHS_BODY_BYTES) throw pathsTooLarge();
  }

  const body = paths.length === 0 ? "" : paths.join(PATH_END) + PATH_END;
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
  for (let file = await frames.exported(); file !== null; file = await frames.exported()) yield file;
}

async function exportFiles(workspace: WorkspaceRequests, ref: string, dir: string): Promise<{ commit: string; files: AsyncGenerator<ExportedFile> }> {
  const frames = await framesOf(workspace.fetch(`/export?${new URLSearchParams({ ref, dir })}`));

  try {
    const header = await frames.next();

    if (!("commit" in header)) throw new Error("the workspace answered an export without its commit");

    return { commit: header.commit, files: closeOnStreamEnd(() => exportedFiles(frames), () => frames.close()) };
  } catch (e) {
    await frames.close();
    throw e;
  }
}
