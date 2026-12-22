import { type Admission, BusyError, InputError, LimitError, type Limits, checkPath, fileLimit, MAX_READ_BYTES, MAX_READ_PATHS, READ_HELD_PER_BYTE, type Repository } from "grove-store";
import { BodyTimeoutError } from "grove-store/errors";
import { readBody } from "grove-git";
import { UserError } from "rivetkit";
import { userErrorOf } from "./errors.js";
import { type Holding, asyncGeneratorToReadableStream } from "./pumped.js";
import { type Header, MAX_PATHS_BODY_BYTES, PATH_END, pathsTooLarge, tooManyPaths } from "./workspace-frames.js";

const line = (header: Header) => Buffer.from(`${JSON.stringify(header)}\n`);

async function* fileFrames(bytes: Uint8Array | null): AsyncGenerator<Uint8Array> {
  yield line({ size: bytes === null ? null : bytes.byteLength });

  if (bytes !== null) yield bytes;
}

async function* framed(frames: AsyncGenerator<Uint8Array> | Error): AsyncGenerator<Uint8Array> {
  try {
    if (frames instanceof Error) throw frames;

    yield* frames;
    yield line({ done: true });
  } catch (e) {
    const err = userErrorOf(e instanceof Error ? e : new Error(String(e)));

    if (!(err instanceof UserError)) throw err;

    yield line({ error: { code: err.code, message: err.message, metadata: err.metadata } });
  }
}

const UTF16_BYTES_PER_UTF8_BYTE = 2;
const HELD_PATH_BYTES = 64;
const PATHS_HELD_BYTES = MAX_PATHS_BODY_BYTES + UTF16_BYTES_PER_UTF8_BYTE * MAX_PATHS_BODY_BYTES + MAX_READ_PATHS * HELD_PATH_BYTES;
const reading = (bytes: number) => READ_HELD_PER_BYTE * bytes;
const READ_MANY_HELD_BYTES = PATHS_HELD_BYTES + reading(MAX_READ_BYTES);

async function pathsOf(req: Request, admission: Admission): Promise<string[]> {
  try {
    const { body, tooLarge } = await readBody(req, { maxBytes: MAX_PATHS_BODY_BYTES, plainOverflow: "cancel", deadline: { totalMs: admission.fetchBodyMs } });

    if (tooLarge) throw pathsTooLarge();

    return pathList(body);
  } catch (e) {
    if (e instanceof BodyTimeoutError) throw new LimitError(`the paths took over ${admission.fetchBodyMs / 1000} s to arrive`);

    throw e;
  }
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function utf8(bytes: Uint8Array): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw notPaths();
  }
}

function pathCount(body: Buffer): number {
  let count = 0;

  for (let end = body.indexOf(PATH_END); end !== -1; end = body.indexOf(PATH_END, end + 1)) {
    if (count === MAX_READ_PATHS) throw tooManyPaths();

    count++;
  }

  return count;
}

function pathList(body: Buffer): string[] {
  const count = pathCount(body);
  const paths: string[] = [];
  let start = 0;

  while (paths.length < count) {
    const end = body.indexOf(PATH_END, start);

    if (end === start) throw new InputError("a path to read is never empty");

    paths.push(utf8(body.subarray(start, end)));
    start = end + 1;
  }

  if (start !== body.byteLength) throw notPaths();

  return paths;
}

const notPaths = () => new InputError("the paths are not UTF-8 text, each ended by NUL");

type ManyRead = { files: (Uint8Array | null)[] } | { error: Error };

async function readMany(repo: Repository, ref: string, req: Request, admission: Admission): Promise<ManyRead> {
  try {
    return { files: await repo.readMany(ref, await pathsOf(req, admission)) };
  } catch (e) {
    return { error: e instanceof Error ? e : new Error(String(e)) };
  }
}

async function* readManyFrames(read: ManyRead): AsyncGenerator<Uint8Array> {
  if ("error" in read) throw read.error;

  for (const bytes of read.files) yield* fileFrames(bytes);
}

async function* exportFrames(repo: Repository, ref: string, dir: string): AsyncGenerator<Uint8Array> {
  const { commit, files } = await repo.exportFiles(ref, dir);

  yield line({ commit });

  for await (const file of files) {
    yield line({ path: file.path, mode: file.mode, size: file.bytes.byteLength });
    yield file.bytes;
  }
}

const HELD_LINE_BYTES = 64 << 10;
const HELD_FILE_BYTES = 256;

interface Answer {
  frames: AsyncGenerator<Uint8Array>;
  bytes: number;
}

interface Plan {
  bytes: number;
  answer(): Promise<Answer>;
}

type Until = Omit<Holding, "release">;

const answered = (frames: AsyncGenerator<Uint8Array>, bytes: number): Answer => ({ frames, bytes });

const fileAnswer = (bytes: Uint8Array | null) => answered(fileFrames(bytes), HELD_LINE_BYTES + (bytes?.byteLength ?? 0));

export async function readPlan(repo: Repository, ref: string, path: string): Promise<Plan> {
  checkPath(path);

  const commit = await repo.resolve(ref);

  if (commit === null) return { bytes: HELD_LINE_BYTES, answer: async () => fileAnswer(null) };

  const found = await repo.stat(commit, path);

  return { bytes: HELD_LINE_BYTES + reading(found?.size ?? 0), answer: async () => fileAnswer(await repo.read(commit, path)) };
}

function manyAnswer(read: ManyRead): Answer {
  const files = "error" in read ? [] : read.files;
  const bytes = files.reduce((sum, file) => sum + HELD_FILE_BYTES + (file?.byteLength ?? 0), HELD_LINE_BYTES);

  return answered(readManyFrames(read), bytes);
}

export function readManyPlan(repo: Repository, ref: string, req: Request, admission: Admission): Plan {
  return { bytes: READ_MANY_HELD_BYTES, answer: async () => manyAnswer(await readMany(repo, ref, req, admission)) };
}

export function exportPlan(repo: Repository, ref: string, dir: string, limits: Limits): Plan {
  const bytes = HELD_LINE_BYTES + reading(fileLimit(limits.maxFileBytes));

  return { bytes, answer: async () => answered(exportFrames(repo, ref, dir), bytes) };
}

const refused = (e: Error) => new Response(asyncGeneratorToReadableStream(framed(e)));

async function madeWithin(release: Holding["release"], answer: () => Promise<Answer>): Promise<Answer> {
  try {
    return await answer();
  } catch (e) {
    release();
    throw e;
  }
}

export async function held(admission: Admission, until: Until, plan: () => Promise<Plan>): Promise<Response> {
  try {
    const { bytes, answer } = await plan();
    const release = await admission.enter(bytes, admission.requestWaitMs);

    if (release === null) return refused(new BusyError());

    const made = await madeWithin(release, answer);

    admission.shrink(release, Math.min(made.bytes, bytes));

    return new Response(asyncGeneratorToReadableStream(framed(made.frames), { release, ...until }));
  } catch (e) {
    return refused(e instanceof Error ? e : new Error(String(e)));
  }
}
