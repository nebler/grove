type Release = () => void;

export const yielded = () => new Promise<void>((resolve) => setImmediate(resolve));

export function closeOnStreamEnd<T>(make: () => AsyncGenerator<T>, end: () => void | Promise<void>): AsyncGenerator<T> {
  let cleanup: Promise<void> | undefined;

  const finish = async (failing: boolean) => {
    try {
      await (cleanup ??= Promise.resolve().then(end));
    } catch (e) {
      if (!failing) throw e;
    }
  };

  async function* reading(): AsyncGenerator<T> {
    let failing = false;

    try {
      yield* make();
    } catch (e) {
      failing = true;
      throw e;
    } finally {
      await finish(failing);
    }
  }

  const stream = reading();
  const [next, returned, thrown] = [stream.next.bind(stream), stream.return.bind(stream), stream.throw.bind(stream)];
  let state: "unread" | "reading" | "closedUnread" = "unread";

  const ending = async (finishGenerator: () => Promise<IteratorResult<T>>) => {
    if (state === "unread") state = "closedUnread";

    let result: IteratorResult<T>;

    try {
      result = await finishGenerator();
    } catch (error) {
      if (state === "closedUnread") await finish(true);

      throw error;
    }

    if (state === "closedUnread") await finish(false);

    return result;
  };

  stream.next = (...args) => {
    if (state === "unread") state = "reading";

    return next(...args);
  };

  stream.return = (value: undefined) => ending(() => returned(value));
  stream.throw = (e: Error) => ending(() => thrown(e));

  return stream;
}

function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);

    timer.unref();
    work.finally(() => clearTimeout(timer)).then(() => resolve(), reject);
  });
}

export function releaseOnStreamEndOrIdle<T>(chunks: AsyncGenerator<T>, release: Release, idleMs: number, abandoned = `the pack was not read for ${idleMs / 1000} s; the fetch was aborted`, pieces: (value: T) => number = () => 1): AsyncGenerator<T> {
  let idle = false;
  let reading = false;
  let closed = false;
  let freed: Promise<void> | undefined;

  const free = () =>
    (freed ??= (async () => {
      clearTimeout(timer);

      try {
        await (reading ? settledWithin(chunks.return(undefined), idleMs) : chunks.return(undefined));
      } finally {
        release();
      }
    })());

  const abort = () => {
    idle = true;
    free().then(undefined, () => undefined);
  };

  let timer = setTimeout(abort, idleMs);

  timer.unref();

  const stream = closeOnStreamEnd(async function* () {
    for (;;) {
      clearTimeout(timer);

      if (idle) throw new Error(abandoned);

      let r: IteratorResult<T>;

      reading = true;

      try {
        r = await chunks.next();
      } catch (e) {
        if (closed) return;

        throw e;
      } finally {
        reading = false;
      }

      if (r.done || closed) return;

      timer = setTimeout(abort, idleMs * pieces(r.value));
      timer.unref();
      yield r.value;
    }
  }, free);

  const returned = stream.return.bind(stream);

  stream.return = (value: undefined) => {
    if (!reading) return returned(value);

    closed = true;

    return free().then(() => ({ done: true, value }));
  };

  return stream;
}
