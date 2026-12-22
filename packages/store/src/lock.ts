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

  share(): Promise<Release> {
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
