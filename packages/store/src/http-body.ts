import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { BodyBytes } from "./body.js";
import { InputError, LimitError } from "./errors.js";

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

/**
 * Reads a request body, holding at most `max` bytes of it, compressed or gunzipped. A push's
 * plain body over `max` is read on and dropped (`drain`) up to twice the limit, so that git gets
 * our refusal and reports it instead of a broken connection. Past that, or for a fetch, the rest
 * is cancelled.
 */
export async function readBody(req: Request, { maxBytes, plainOverflow, deadline }: BodyReadOptions): Promise<Body> {
  if (req.headers.get("content-encoding")?.trim().toLowerCase() === "gzip") return gunzipBody(req, maxBytes, deadline);

  const parts = new BodyBytes(maxBytes);
  let receivedBytes = 0;
  let tooLarge = false;
  const src = req.body ? (deadline ? readRequestChunks(req.body, deadline) : req.body) : [];

  for await (const chunk of src) {
    receivedBytes += chunk.length;

    // What fits is kept even when the body is too large: a push's commands come first, so the
    // refusal can still name its refs.
    if (!tooLarge) {
      const fit = Math.min(chunk.length, maxBytes - (receivedBytes - chunk.length));

      parts.append(chunk.subarray(0, fit));
      tooLarge = fit < chunk.length;
    }

    if (tooLarge && (plainOverflow === "cancel" || receivedBytes > 2 * maxBytes)) break;
  }

  return { body: parts.bytes(), tooLarge };
}

/** A gzipped body, gunzipped as it streams: both its compressed bytes and what they make must stay within `max`. */
async function gunzipBody(req: Request, maxBytes: number, deadline?: BodyDeadline): Promise<Body> {
  if (!req.body) throw new InputError("the body isn't gzip: it is empty");

  const parts = new BodyBytes(maxBytes);
  const cancelInput = new AbortController();
  const chunks = readRequestChunks(req.body, deadline, cancelInput.signal);
  let compressedBytes = 0;
  let inflatedBytes = 0;
  let inflatedOverLimit = false;
  let timedOut: BodyTimeoutError | undefined;

  const readCompressed = async () => {
    try {
      const next = await chunks.next();

      if (next.done) return undefined;

      const fit = Math.min(next.value.length, maxBytes - compressedBytes);

      compressedBytes += next.value.length;

      return next.value.subarray(0, fit);
    } catch (error) {
      if (error instanceof BodyTimeoutError) timedOut = error;

      throw error;
    }
  };

  let reading: ReturnType<typeof readCompressed> | undefined;

  try {
    await pipeline(
      async function* (options?: { signal: AbortSignal }) {
        options?.signal.addEventListener("abort", () => {
          if (!inflatedOverLimit) cancelInput.abort();
        }, { once: true });

        while (!inflatedOverLimit && compressedBytes <= maxBytes) {
          reading = readCompressed();

          const chunk = await reading;

          if (chunk === undefined || inflatedOverLimit) return;

          if (chunk.length) yield chunk;
        }
      },
      createGunzip(),
      async (gunzipped: AsyncIterable<Buffer>) => {
        for await (const chunk of gunzipped) {
          const fit = Math.min(chunk.length, maxBytes - inflatedBytes);

          inflatedBytes += chunk.length;

          if (fit) parts.append(chunk.subarray(0, fit));

          if (fit < chunk.length) {
            inflatedOverLimit = true;
            throw new LimitError("body over the limit");
          }
        }
      },
    );
  } catch (error) {
    if (timedOut) throw timedOut;

    if (inflatedOverLimit) {
      await reading;

      while (compressedBytes <= maxBytes && await readCompressed() !== undefined) {}
    } else if (compressedBytes <= maxBytes) {
      throw new InputError(`the body isn't gzip: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    cancelInput.abort();
    await chunks.return(undefined);
  }

  return { body: parts.bytes(), tooLarge: inflatedOverLimit || compressedBytes > maxBytes };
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
