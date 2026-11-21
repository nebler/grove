type Release = () => void;

/**
 * A stream of what `make` yields, which runs `end` once as it ends, fails or is returned or thrown
 * into: before its first read too, when a generator ends without running its body, `finally`
 * included. `make` is not called for a stream ended unread, and a read after it finds it over.
 * Where the stream fails and `end` fails too, the stream's error stands.
 */
export function closeOnStreamEnd<T>(make: () => AsyncGenerator<T>, end: () => void | Promise<void>): AsyncGenerator<T> {
  let ended: Promise<void> | undefined;

  /** `end`, once however often it is asked; its error is thrown unless another is already on its way. */
  const finish = async (failing: boolean) => {
    try {
      await (ended ??= Promise.resolve().then(end));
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

  const ending = async (own: () => Promise<IteratorResult<T>>) => {
    if (state === "unread") state = "closedUnread";

    let result: IteratorResult<T>;

    try {
      result = await own();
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

  stream.return = (value) => ending(() => returned(value));
  stream.throw = (e) => ending(() => thrown(e));

  return stream;
}

/**
 * `chunks`, calling `release` once it ends, fails or is returned, or once nobody has asked for its
 * next chunk for `idleMs` (counted from now, so a stream never read is released too): a client
 * that stops reading must not keep gc waiting. After the timeout, the next read fails.
 */
export function releaseOnStreamEndOrIdle(chunks: AsyncGenerator<Buffer>, release: Release, idleMs: number): AsyncGenerator<Buffer> {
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
    // Nobody is reading to be told; the share is released whether the pack ends well or not.
    free().then(undefined, () => undefined);
  };

  let timer = setTimeout(abort, idleMs);

  // A stream left unread mustn't keep the process up.
  timer.unref();

  return closeOnStreamEnd(async function* () {
    for (;;) {
      clearTimeout(timer);

      if (idle) throw new Error(`the pack was not read for ${idleMs / 1000} s; the fetch was aborted`);

      const r = await chunks.next();

      if (r.done) return;

      timer = setTimeout(abort, idleMs);
      timer.unref();
      yield r.value;
    }
  }, free);
}
