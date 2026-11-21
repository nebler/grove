// The repository's read/write lock, in memory: requests share it; gc, a fork's seal and clear
// take it alone. A lock in memory is enough because a host keeps one Repository per database at
// a time (an actor, a Durable Object), so every request on the database passes through it.
//
// Exclusive operations get the lock in arrival order. During gc's grace period, shares can
// join the requests already under way unless another exclusive operation is queued.

type Release = () => void;

interface Waiter {
  alone: boolean;
  yielding?: boolean;
  grant: (release: Release) => void;
}

export class Lock {
  #shares = 0;
  #alone = false;
  readonly #queue: Waiter[] = [];

  /** Waits for a share; resolves with its release. */
  share(): Promise<Release> {
    return new Promise((grant) => this.#enqueue({ alone: false, grant }));
  }

  /** Waits up to `ms` for exclusive access. During `graceMs`, readers may join active shares. */
  alone(ms = Infinity, graceMs = 0): Promise<Release | null> {
    return new Promise((resolve) => {
      const w: Waiter = { alone: true, yielding: graceMs > 0, grant: (release) => {
        clearTimeout(grace);
        clearTimeout(timer);
        resolve(release);
      } };

      const grace = graceMs > 0 ? setTimeout(() => {
        w.yielding = false;
      }, graceMs) : undefined;

      const timer = ms === Infinity ? undefined : setTimeout(() => {
        const i = this.#queue.indexOf(w);

        if (i < 0) return;

        clearTimeout(grace);
        this.#queue.splice(i, 1);
        resolve(null);
        // Shares queued behind it may run now.
        this.#serve();
      }, ms);

      this.#enqueue(w);
    });
  }

  #enqueue(w: Waiter) {
    this.#queue.push(w);
    this.#serve();
  }

  #serve() {
    while (!this.#alone && this.#queue.length) {
      let i = 0;

      if (this.#shares > 0 && this.#queue[0]?.alone) {
        // A regular writer must never be overtaken by a reader passing gc.
        if (this.#queue.some((w) => w.alone && !w.yielding)) return;

        i = this.#queue.findIndex((w) => !w.alone);
      }

      const w = this.#queue[i];

      if (w === undefined) return;

      this.#queue.splice(i, 1);

      if (w.alone) this.#alone = true;
      else this.#shares++;

      w.grant(this.#releaser(w.alone));
    }
  }

  /** A release that frees its hold once, however many times it is called. */
  #releaser(alone: boolean): Release {
    let held = true;

    return () => {
      if (!held) return;

      held = false;

      if (alone) this.#alone = false;
      else this.#shares--;

      this.#serve();
    };
  }
}

/**
 * A stream of what `make` yields, which runs `end` once as it ends, fails or is returned or thrown
 * into: before its first read too, when a generator ends without running its body, `finally`
 * included. `make` is not called for a stream ended unread, and a read after it finds it over.
 * Where the stream fails and `end` fails too, the stream's error stands.
 */
export function endsOnReturn<T>(make: () => AsyncGenerator<T>, end: () => void | Promise<void>): AsyncGenerator<T> {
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
  let begun = false;
  // Ended before its first read: the body never runs, so `end` is run by the calls that end it.
  let unread = false;

  /** The generator's own ending, asked before anything is awaited so that no later read starts the stream; then `end`, awaited by every call that ends a stream ended unread. */
  const ending = async (own: () => Promise<IteratorResult<T>>) => {
    if (!begun) unread = true;

    begun = true;

    let failing = false;

    try {
      return await own();
    } catch (e) {
      failing = true;
      throw e;
    } finally {
      if (unread) await finish(failing);
    }
  };

  stream.next = (...args) => {
    begun = true;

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
export function heldUntilRead(chunks: AsyncGenerator<Buffer>, release: Release, idleMs: number): AsyncGenerator<Buffer> {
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

  return endsOnReturn(async function* () {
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
