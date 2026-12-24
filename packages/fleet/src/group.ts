import type { Row, Sql, SqlValue } from "grove-store";
import { type TogetherSql, runsSeveral, togetherSql } from "./together.js";

const MOST_TOGETHER = 64;
const MOST_BYTES = 8 << 20;
const OPEN_MS = 25;

interface Waiting {
  run(shared: TogetherSql, sent: (bytes: number) => void): Promise<void>;
  committed(): void;
  lost(cause: unknown): void;
}

interface Handle {
  tx: Sql;
  close(): Promise<void>;
}

function handleOn(shared: TogetherSql, sent: (bytes: number) => void): Handle {
  const running: Promise<unknown>[] = [];
  let open = true;

  const tx: Sql = {
    execute: <R extends Row = Row>(text: string, ...params: SqlValue[]) => {
      if (!open) return Promise.reject(new Error("the transaction this statement belongs to has ended"));

      sent(params.reduce<number>((n, p) => n + (p instanceof Uint8Array ? p.length : String(p).length), 0));

      const answer = shared.execute<R>(text, ...params);

      running.push(answer.catch(() => undefined));

      return answer;
    },
    transaction: (work) => work(tx),
  };

  return {
    tx,
    close: async () => {
      open = false;
      await Promise.all(running);
    },
  };
}

function waitingFor<T>(work: (tx: Sql) => Promise<T>, resolve: (value: T) => void, reject: (cause: unknown) => void): Waiting {
  let settle = () => reject(new Error("a transaction's group committed before the transaction ran"));

  return {
    run: async (shared, sent) => {
      await shared.begin();

      const { tx, close } = handleOn(shared, sent);

      try {
        const value = await work(tx);

        await close();
        await shared.end();
        settle = () => resolve(value);
      } catch (e) {
        settle = () => reject(e);
        await close();
        await shared.undo();
      }
    },
    committed: () => settle(),
    lost: reject,
  };
}

export function groupedSql(sql: Sql): Sql {
  const waiting: Waiting[] = [];
  let committing = false;
  let several: Promise<boolean> | undefined;

  const commitGroup = async (group: Waiting[]) => sql.transaction(async (tx) => {
    const shared = togetherSql(tx, await (several ??= runsSeveral(tx)));
    const opened = performance.now();
    let bytes = 0;

    const mayGrow = () => group.length < MOST_TOGETHER && bytes < MOST_BYTES && performance.now() - opened < OPEN_MS;

    for (let next = waiting.shift(); next; next = mayGrow() ? waiting.shift() : undefined) {
      group.push(next);
      await next.run(shared, (sent) => {
        bytes += sent;
      });
    }
  });

  const commitAll = async () => {
    committing = true;

    while (waiting.length > 0) {
      const group: Waiting[] = [];

      try {
        await commitGroup(group);

        for (const done of group) done.committed();
      } catch (e) {
        for (const failed of group.length > 0 ? group : waiting.splice(0, 1)) failed.lost(e);
      }
    }

    committing = false;
  };

  return {
    execute: (text, ...params) => sql.execute(text, ...params),
    transaction: <T>(work: (tx: Sql) => Promise<T>) => new Promise<T>((resolve, reject) => {
      waiting.push(waitingFor(work, resolve, reject));

      if (!committing) void commitAll();
    }),
  };
}
