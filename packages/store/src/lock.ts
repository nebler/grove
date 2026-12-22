import { AsyncLocalStorage } from "node:async_hooks";

type Release = () => void;

export type Hold = <T>(work: () => Promise<T>) => Promise<T>;

export const alreadyHeld: Hold = (work) => work();

interface Waiter {
  alone: boolean;
  grant: (release: Release) => void;
}

export class Lock {
  #shares = 0;
  #alone = false;
  readonly #queue: Waiter[] = [];
  readonly #lending = new AsyncLocalStorage<{ open: boolean }>();

  async lend(part: () => Promise<void>): Promise<void> {
    const lending = { open: true };

    try {
      await this.#lending.run(lending, part);
    } finally {
      lending.open = false;
      this.#lending.disable();
    }
  }

  async share(): Promise<Release> {
    this.refuseInsideLending();

    return new Promise((grant) => this.#enqueue({ alone: false, grant }));
  }

  get shared(): boolean {
    return this.#shares > 0;
  }

  aloneNow(): Release | null {
    if (this.#alone || this.#shares > 0 || this.#queue.length > 0) return null;

    this.#alone = true;

    return this.#releaser(true);
  }

  async alone(ms = Infinity): Promise<Release | null> {
    if (ms === Infinity) this.refuseInsideLending();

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
        this.#serve();
      }, ms);

      this.#enqueue(w);
    });
  }

  refuseInsideLending() {
    if (this.#lending.getStore()?.open) throw new Error("a call on the repository from inside a commit's alongside would wait for that commit to end: use the sql it was given, or call after the commit");
  }

  #enqueue(w: Waiter) {
    this.#queue.push(w);
    this.#serve();
  }

  #serve() {
    while (this.#queue.length) {
      const w = this.#queue[0];

      if (w === undefined || this.#alone || (w.alone && this.#shares > 0)) return;

      this.#queue.shift();

      if (w.alone) this.#alone = true;
      else this.#shares++;

      w.grant(this.#releaser(w.alone));
    }
  }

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
