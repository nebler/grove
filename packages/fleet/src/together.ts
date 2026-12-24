import type { Row, Sql, SqlValue } from "grove-store";

const MOST_LITERAL_BYTES = 64 << 10;
const MOST_TRIP_CHARS = 256 << 10;
const HELD_BACK = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO\s+fleet_|UPDATE\s+fleet_|DELETE\s+FROM\s+fleet_)/i;
const ANSWERS = /^\s*(?:SELECT|WITH)\b[\s\S]*\bfleet_|\bRETURNING\b/i;
const QUOTED_OR_PARAMETER = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\?(\d*)/g;

interface Statement {
  text: string;
  params: SqlValue[];
}

interface Held extends Statement {
  alone: string;
}

export interface TogetherSql extends Pick<Sql, "execute"> {
  begin(): Promise<void>;
  end(): Promise<void>;
  undo(): Promise<void>;
}

const bytesOf = (params: SqlValue[]) => params.reduce<number>((n, p) => n + (p instanceof Uint8Array ? 2 * p.length : String(p).length), 0);

function literal(value: SqlValue): string | undefined {
  if (value === null) return "NULL";

  // An empty blob stays a parameter: some node:sqlite builds bind it as NULL, so x'' would not be the value a parameter is.
  if (value instanceof Uint8Array) return value.length === 0 ? undefined : `x'${Buffer.from(value.buffer, value.byteOffset, value.length).toString("hex")}'`;

  const text = String(value);

  if (text === value) return text.includes("\0") ? undefined : `'${text.replaceAll("'", "''")}'`;

  if (!/^-?\d{1,18}$/.test(text) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return undefined;

  return text.startsWith("-") ? `(${text})` : text;
}

export function withLiterals({ text, params }: Statement): string | undefined {
  if (bytesOf(params) > MOST_LITERAL_BYTES) return undefined;

  const literals = params.map(literal);
  let next = 0;
  let whole = true;

  const alone = text.replace(QUOTED_OR_PARAMETER, (found, digits?: string) => {
    if (digits === undefined) return found;

    next = digits === "" ? next + 1 : Number(digits);

    const value = literals[next - 1];

    if (value === undefined) whole = false;

    return value ?? found;
  });

  return whole ? alone : undefined;
}

export async function runsSeveral(sql: Pick<Sql, "execute">): Promise<boolean> {
  try {
    const rows = await sql.execute<{ n: number }>("SELECT 1 AS n; SELECT 2 AS n");

    return rows.length === 1 && rows[0]?.n === 2;
  } catch {
    return false;
  }
}

export function togetherSql(sql: Pick<Sql, "execute">, several: boolean): TogetherSql {
  let held: Held[] = [];
  let chars = 0;
  let written: Promise<unknown> = Promise.resolve();
  let failure: { cause: unknown } | undefined;
  let begun = false;

  const send = <R extends Row>(last?: Statement, lastAlone?: string): Promise<R[]> => {
    const trip = held;
    const before = written;

    held = [];
    chars = 0;

    const run = async (): Promise<R[]> => {
      await before;

      if (failure) throw failure.cause;

      const [first] = trip;

      if (first === undefined) return last ? sql.execute<R>(last.text, ...last.params) : [];

      begun = true;

      if (trip.length === 1 && !last) return sql.execute<R>(first.text, ...first.params);

      return sql.execute<R>([...trip.map((s) => s.alone), ...(lastAlone === undefined ? [] : [lastAlone])].join(";\n"));
    };

    const answer = run();

    if (trip.length > 0) {
      written = answer.catch((cause: unknown) => {
        failure ??= { cause };
      });
    }

    return answer;
  };

  const hold = async (statement: Statement): Promise<boolean> => {
    const alone = several ? withLiterals(statement) : undefined;

    if (alone === undefined) return false;

    if (chars + alone.length > MOST_TRIP_CHARS) await send();

    held.push({ ...statement, alone });
    chars += alone.length;

    return true;
  };

  return {
    execute: async <R extends Row = Row>(text: string, ...params: SqlValue[]): Promise<R[]> => {
      const statement = { text, params };
      const answers = ANSWERS.test(text);

      if (!answers && HELD_BACK.test(text) && (await hold(statement))) return [];

      if (held.length > 0) {
        const alone = answers ? withLiterals(statement) : undefined;

        if (alone !== undefined && chars + alone.length <= MOST_TRIP_CHARS) return send<R>(statement, alone);

        await send();
      }

      return send<R>(statement);
    },
    begin: async () => {
      failure = undefined;
      begun = false;

      if (!(await hold({ text: "SAVEPOINT grouped", params: [] }))) {
        begun = true;
        await sql.execute("SAVEPOINT grouped");
      }
    },
    end: async () => {
      if (!(await hold({ text: "RELEASE grouped", params: [] }))) await sql.execute("RELEASE grouped");

      await send();
    },
    undo: async () => {
      held = [];
      chars = 0;
      await written;

      if (!begun) return;

      await sql.execute("ROLLBACK TO grouped");
      await sql.execute("RELEASE grouped");
    },
  };
}
