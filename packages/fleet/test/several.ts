import type { Row, Sql, SqlValue } from "grove-store";

const PARTS = /(?:'(?:[^']|'')*'|"(?:[^"]|"")*"|[^'";])+/g;

export interface Trips {
  sent: string[][];
}

export function runningSeveral(sql: Sql, trips: Trips = { sent: [] }): Sql {
  const on = (inner: Sql, inTransaction: boolean): Sql => ({
    execute: async <R extends Row = Row>(text: string, ...params: SqlValue[]) => {
      const parts = params.length > 0 || /^\s*CREATE\b/i.test(text) ? [text] : (text.match(PARTS) ?? []).filter((part) => part.trim() !== "");
      let rows: R[] = [];

      if (inTransaction) trips.sent.push(parts.map((part) => part.trim()));

      for (const part of parts) {
        const answer = await inner.execute<R>(part, ...params);

        if (/^\s*(?:SELECT|WITH)\b|\bRETURNING\b/i.test(part)) rows = answer;
      }

      return rows;
    },
    transaction: (work) => inner.transaction((tx) => work(on(tx, true))),
  });

  return on(sql, false);
}
