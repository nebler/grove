export const PUMPED_BUFFER_BYTES = 2 << 20;

export function pumped(response: Response): Response {
  if (response.body === null) return response;

  const reader = response.body.getReader();
  let buffer = Buffer.allocUnsafeSlow(0);
  let unsent: Uint8Array = buffer;

  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      while (unsent.length === 0) {
        const next = await reader.read();

        if (next.done) {
          ctl.close();

          return;
        }

        unsent = next.value;
      }

      if (unsent.length > buffer.length && buffer.length < PUMPED_BUFFER_BYTES) {
        buffer = Buffer.allocUnsafeSlow(Math.min(PUMPED_BUFFER_BYTES, Math.max(unsent.length, 2 * buffer.length)));
      }

      const sent = Math.min(unsent.length, buffer.length);

      buffer.set(unsent.subarray(0, sent));
      unsent = sent === unsent.length ? new Uint8Array(0) : unsent.subarray(sent);
      ctl.enqueue(buffer.subarray(0, sent));
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });

  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export interface Holding {
  release(): void;
  signal: AbortSignal;
  idleMs: number;
}

const abandoned = (idleMs: number) => new Error(`the answer was not read for ${idleMs / 1000} s; it was abandoned`);

export function asyncGeneratorToReadableStream(chunks: AsyncGenerator<Uint8Array>, holding?: Holding): ReadableStream<Uint8Array> {
  const finished = new AbortController();
  const ended = holding === undefined ? finished.signal : AbortSignal.any([finished.signal, holding.signal]);
  let idle: NodeJS.Timeout | undefined;
  let reading = false;
  let unsent: Uint8Array = new Uint8Array(0);

  const waitForPull = () => {
    if (holding === undefined || ended.aborted) return;

    idle = setTimeout(() => finished.abort(abandoned(holding.idleMs)), holding.idleMs);
    idle.unref();
  };

  const end = () => {
    clearTimeout(idle);
    unsent = new Uint8Array(0);

    const closed = chunks.return(undefined).catch(() => undefined);

    if (reading) closed.finally(() => holding?.release()).catch(() => undefined);
    else holding?.release();
  };

  if (ended.aborted) end();
  else ended.addEventListener("abort", end, { once: true });

  waitForPull();

  const nextChunk = async (): Promise<IteratorResult<Uint8Array>> => {
    reading = true;

    try {
      return await chunks.next();
    } finally {
      reading = false;
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      clearTimeout(idle);
      ended.throwIfAborted();

      try {
        if (unsent.length === 0) {
          const { value, done } = await nextChunk();

          ended.throwIfAborted();

          if (done) {
            ctl.close();
            finished.abort();

            return;
          }

          unsent = value;
        }

        ctl.enqueue(unsent.subarray(0, PUMPED_BUFFER_BYTES));
        unsent = unsent.length <= PUMPED_BUFFER_BYTES ? new Uint8Array(0) : unsent.subarray(PUMPED_BUFFER_BYTES);
        waitForPull();
      } catch (e) {
        finished.abort(e);
        throw e;
      }
    },
    async cancel(reason) {
      try {
        await chunks.return(undefined);
      } finally {
        finished.abort(reason);
      }
    },
  }, { highWaterMark: 0 });
}
