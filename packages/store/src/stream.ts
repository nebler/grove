type Release = () => void;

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

export function releaseOnStreamEndOrIdle<T>(chunks: AsyncGenerator<T>, release: Release, idleMs: number, abandoned = `the pack was not read for ${idleMs / 1000} s; the fetch was aborted`): AsyncGenerator<T> {
  let idle = false;
  let freed: Promise<void> | undefined;

  const free = () =>
    (freed ??= (async () => {
      clearTimeout(timer);

      try {
        await chunks.return(undefined);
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

  return closeOnStreamEnd(async function* () {
    for (;;) {
      clearTimeout(timer);

      if (idle) throw new Error(abandoned);

      const r = await chunks.next();

      if (r.done) return;

      timer = setTimeout(abort, idleMs);
      timer.unref();
      yield r.value;
    }
  }, free);
}
