import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { BodyBytes } from "./body.js";
import { InputError, LimitError, TooLargeError } from "./errors.js";

interface Body {
  body: Buffer;
  tooLarge: boolean;
}

export class BodyTimeoutError extends Error {}

export interface BodyDeadline {
  totalMs: number;
  idleMs?: number;
}

async function* readRequestChunks(
  body: ReadableStream<Uint8Array>, deadline: BodyDeadline | undefined, signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const endAt = deadline ? performance.now() + deadline.totalMs : Infinity;

  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };

  let ended = false;

  signal?.addEventListener("abort", cancel, { once: true });

  try {
    while (true) {
      const chunk = deadline ? await readBefore(reader, Math.min(endAt - performance.now(), deadline.idleMs ?? Infinity)) : await reader.read();

      if (chunk.done) {
        ended = true;

        return;
      }

      yield chunk.value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);

    if (!ended) cancel();

    reader.releaseLock();
  }
}

async function readBefore(reader: ReadableStreamDefaultReader<Uint8Array>, waitMs: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (waitMs <= 0) throw new BodyTimeoutError("request body timed out");

  let timer: NodeJS.Timeout | undefined;
  const pending = reader.read();

  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    timer = setTimeout(() => reject(new BodyTimeoutError("request body timed out")), waitMs);
    pending.then(resolve, reject);
  }).finally(() => clearTimeout(timer));
}

interface BodyReadOptions {
  maxBytes: number;
  plainOverflow: "cancel" | "drain";
  deadline?: BodyDeadline | undefined;
}

export async function readBody(req: Request, { maxBytes, plainOverflow, deadline }: BodyReadOptions): Promise<Body> {
  if (req.headers.get("content-encoding")?.trim().toLowerCase() === "gzip") return gunzipBody(req, maxBytes, deadline);

  const parts = new BodyBytes(maxBytes);
  let receivedBytes = 0;
  let tooLarge = false;
  const src = req.body ? (deadline ? readRequestChunks(req.body, deadline) : req.body) : [];

  for await (const chunk of src) {
    receivedBytes += chunk.length;

    if (!tooLarge) {
      const fit = Math.min(chunk.length, maxBytes - (receivedBytes - chunk.length));

      parts.append(chunk.subarray(0, fit));
      tooLarge = fit < chunk.length;
    }

    if (tooLarge && (plainOverflow === "cancel" || receivedBytes > 2 * maxBytes)) break;
  }

  return { body: parts.bytes(), tooLarge };
}

class CompressedInput {
  readonly #cancel = new AbortController();
  readonly #chunks: AsyncGenerator<Uint8Array, void, undefined>;
  #remainingBytes: number;
  #pending: Promise<Uint8Array | undefined> | undefined;

  constructor(body: ReadableStream<Uint8Array>, maxBytes: number, deadline?: BodyDeadline) {
    this.#chunks = readRequestChunks(body, deadline, this.#cancel.signal);
    this.#remainingBytes = maxBytes;
  }

  get overLimit(): boolean {
    return this.#remainingBytes < 0;
  }

  read(): Promise<Uint8Array | undefined> {
    this.#pending = this.#readNext();

    return this.#pending;
  }

  async #readNext(): Promise<Uint8Array | undefined> {
    const next = await this.#chunks.next();

    if (next.done) return undefined;

    const fit = Math.min(next.value.length, this.#remainingBytes);

    this.#remainingBytes -= next.value.length;

    return next.value.subarray(0, fit);
  }

  async drainAfterRefusal(): Promise<void> {
    try {
      await this.#pending;

      while (!this.overLimit && await this.read() !== undefined) {}
    } catch {
      return;
    }
  }

  pendingRead(): Promise<Uint8Array | undefined> | undefined {
    return this.#pending;
  }

  cancel(): void {
    this.#cancel.abort();
  }

  async close(): Promise<void> {
    this.cancel();
    await this.#chunks.return(undefined);
  }
}

const buffersOf = (stream: AsyncIterable<Buffer>): AsyncIterable<Buffer> => stream;

export async function rejectGzipRead(pipelineError: Error, pendingRead: Promise<Uint8Array | undefined> | undefined): Promise<never> {
  try {
    await pendingRead;
  } catch (readError) {
    if (readError instanceof BodyTimeoutError) throw readError;
  }

  if (pipelineError instanceof BodyTimeoutError) throw pipelineError;

  throw new InputError(`the body isn't gzip: ${pipelineError.message}`);
}

type GzipEnding = "complete" | "inflatedLimit" | "wireLimit";

async function inflateWithinLimit(input: CompressedInput, output: BodyBytes, maxBytes: number, drainAllowed: boolean): Promise<GzipEnding> {
  let ending: "complete" | "inflatedLimit" = "complete";
  let remainingBytes = maxBytes;
  const leaveInputOpenForDrain = () => drainAllowed && ending === "inflatedLimit";

  try {
    await pipeline(
      async function* (options?: { signal: AbortSignal }) {
        options?.signal.addEventListener("abort", () => {
          if (!leaveInputOpenForDrain()) input.cancel();
        }, { once: true });

        while (ending === "complete" && !input.overLimit) {
          const chunk = await input.read();

          if (chunk === undefined || ending !== "complete") return;

          if (chunk.length) yield chunk;
        }
      },
      createGunzip(),
      async (gunzipped: AsyncIterable<Buffer>) => {
        for await (const chunk of gunzipped) {
          const fit = Math.min(chunk.length, remainingBytes);

          remainingBytes -= fit;

          if (fit) output.append(chunk.subarray(0, fit));

          if (fit < chunk.length) {
            ending = "inflatedLimit";
            throw new LimitError("body over the limit");
          }
        }
      },
    );
  } catch (error) {
    if (ending !== "complete") return ending;

    if (!input.overLimit) {
      input.cancel();

      const pipelineError = error instanceof Error ? error : new Error(String(error));

      return rejectGzipRead(pipelineError, input.pendingRead());
    }
  }

  return input.overLimit ? "wireLimit" : ending;
}

async function gunzipBody(req: Request, maxBytes: number, deadline?: BodyDeadline): Promise<Body> {
  if (!req.body) throw new InputError("the body isn't gzip: it is empty");

  const input = new CompressedInput(req.body, maxBytes, deadline);
  const output = new BodyBytes(maxBytes);

  try {
    const ending = await inflateWithinLimit(input, output, maxBytes, deadline !== undefined);

    if (ending === "inflatedLimit" && deadline !== undefined) await input.drainAfterRefusal();

    return { body: output.bytes(), tooLarge: ending !== "complete" };
  } finally {
    await input.close();
  }
}

export async function discardBody(req: Request, cap: number, deadlineMs: number): Promise<void> {
  if (!req.body) return;

  const reader = req.body.getReader();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => reader.cancel().catch(() => undefined);

  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      stopped = true;
      void cancel();
      resolve();
    }, deadlineMs);
  });

  const drain = (async () => {
    let seen = 0;

    try {
      while (!stopped) {
        const chunk = await reader.read();

        if (chunk.done) return;

        seen += chunk.value.byteLength;

        if (seen > cap) {
          void cancel();

          return;
        }
      }
    } catch {
      return;
    }
  })();

  try {
    await Promise.race([drain, timedOut]);
  } finally {
    stopped = true;
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export class PushBody {
  readonly #wire: AsyncGenerator<Uint8Array, void, undefined>;
  readonly #max: number;
  readonly #gzip: boolean;
  #wireBytes = 0;
  #ended = false;
  #over = false;

  constructor(req: Request, maxBytes: number, deadline: BodyDeadline) {
    this.#wire = req.body ? readRequestChunks(req.body, deadline) : (async function* () {})();
    this.#max = maxBytes;
    this.#gzip = req.headers.get("content-encoding")?.trim().toLowerCase() === "gzip";
  }

  chunks(): AsyncGenerator<Uint8Array> {
    return this.#gzip ? this.#gunzipped() : this.#plain();
  }

  get over(): boolean {
    return this.#over;
  }

  async drain(chunks: AsyncIterator<Uint8Array>): Promise<void> {
    try {
      for (let next = await chunks.next(); !next.done; next = await chunks.next());
    } catch (e) {
      if (!(e instanceof TooLargeError)) return;
    }

    try {
      while (!this.#ended && this.#wireBytes <= 2 * this.#max) await this.#next();
    } catch {
      return;
    }
  }

  #tooLarge(): TooLargeError {
    this.#over = true;

    return new TooLargeError(this.#max);
  }

  async close(): Promise<void> {
    await this.#wire.return(undefined);
  }

  async #next(): Promise<Uint8Array | undefined> {
    const next = await this.#wire.next();

    if (next.done) {
      this.#ended = true;

      return undefined;
    }

    this.#wireBytes += next.value.length;

    return next.value;
  }

  async *#plain(): AsyncGenerator<Uint8Array> {
    for (let chunk = await this.#next(); chunk; chunk = await this.#next()) {
      const over = this.#wireBytes - this.#max;

      if (over > 0) {
        if (over < chunk.length) yield chunk.subarray(0, chunk.length - over);

        throw this.#tooLarge();
      }

      yield chunk;
    }
  }

  async *#wireUpToMax(): AsyncGenerator<Uint8Array> {
    try {
      yield* this.#plain();
    } catch (e) {
      if (!(e instanceof TooLargeError)) throw e;
    }
  }

  async *#gunzipped(): AsyncGenerator<Uint8Array> {
    const source = Readable.from(this.#wireUpToMax());
    const gunzip = createGunzip();
    let inflated = 0;

    source.on("error", (e) => gunzip.destroy(e));
    source.pipe(gunzip);

    try {
      for await (const chunk of buffersOf(gunzip)) {
        inflated += chunk.length;

        const over = inflated - this.#max;

        if (over > 0) {
          if (over < chunk.length) yield chunk.subarray(0, chunk.length - over);

          throw this.#tooLarge();
        }

        yield chunk;
      }

      if (this.#over) throw this.#tooLarge();
    } catch (e) {
      if (this.#over) throw new TooLargeError(this.#max);

      if (e instanceof TooLargeError || e instanceof BodyTimeoutError) throw e;

      throw new InputError(`the body isn't gzip: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      source.destroy();
      gunzip.destroy();
    }
  }
}
