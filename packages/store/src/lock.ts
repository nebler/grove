// The repository's read/write lock, in memory: requests share it, gc and a fork's seal take it
// alone. This is sound because a host keeps one Repository per database at a time (an actor, a
// Durable Object), so every request on the database passes through this lock.
//
// Waiters are served first come, first served: a request that arrives after a waiting gc waits
// behind it, so a steady stream of requests cannot starve gc. A request holds its share from the
// public method's start to its end; a share is never taken while one is held (a share requested
// behind a queued gc while holding one would wait forever).

type Release = () => void;

interface Waiter {
  alone: boolean;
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

  /** Waits up to `ms` to hold the lock alone; resolves with its release, or null if it waited too long (and then holds nothing). */
  alone(ms = Infinity): Promise<Release | null> {
    return new Promise((resolve) => {
      const w: Waiter = { alone: true, grant: (release) => {
        clearTimeout(timer);
        resolve(release);
      } };

      const timer = ms === Infinity ? undefined : setTimeout(() => {
        const i = this.#queue.indexOf(w);

        if (i < 0) return;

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
    for (let w = this.#queue[0]; w !== undefined; w = this.#queue[0]) {
      if (this.#alone || (w.alone && this.#shares > 0)) return;

      this.#queue.shift();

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
 * `chunks`, which frees `release` when it ends, fails or is returned, or when nobody asks for its
 * next chunk for `idleMs` (counted from now, so a stream never read is freed too): a client that
 * stops reading must not keep gc waiting. Once freed by the timeout it is returned, and the next
 * read fails.
 */
export function heldUntilRead(chunks: AsyncGenerator<Buffer>, release: Release, idleMs: number): AsyncGenerator<Buffer> {
  let idle = false;

  const abort = () => {
    idle = true;
    void chunks.return(undefined).then(release, release);
  };

  let timer = setTimeout(abort, idleMs);

  // A stream left unread mustn't keep the process up.
  timer.unref();

  async function* reading(): AsyncGenerator<Buffer> {
    try {
      for (;;) {
        clearTimeout(timer);

        if (idle) throw new Error(`the pack was not read for ${idleMs / 1000} s; the fetch was aborted`);

        const r = await chunks.next();

        if (r.done) return;

        timer = setTimeout(abort, idleMs);
        timer.unref();
        yield r.value;
      }
    } finally {
      clearTimeout(timer);

      try {
        await chunks.return(undefined);
      } finally {
        release();
      }
    }
  }

  return reading();
}
