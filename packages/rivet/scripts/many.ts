import { createInterface } from "node:readline";
import { createClient } from "rivetkit/client";
import type { Registry } from "../src/registry.js";

const USAGE = [
  "usage: npx tsx scripts/many.ts create <namespace> <name prefix> <first> <count> <at once>",
  "       npx tsx scripts/many.ts fork <namespace> <name prefix> <first> <count> <at once> <source>",
  "       npx tsx scripts/many.ts delete <namespace> <at once>   (names on stdin, one a line)",
  "prints a line as each operation ends: <name> <token, or deleted> <ms> <server's ms or ->, or <name> - <error>; exits 1 if any failed",
].join("\n");

const [verb = "", ns = "", ...rest] = process.argv.slice(2);
const counts = (texts: string[]) => texts.map((t) => (/^[0-9]+$/.test(t) ? Number(t) : Number.NaN));

function refuse(): never {
  console.error(USAGE);
  process.exit(2);
}

interface Plan {
  names: () => AsyncIterable<string>;
  workers: number;
}

function plan(): Plan {
  if (verb === "delete" && rest.length === 1) {
    const [workers = 0] = counts(rest);

    if (!(workers >= 1)) refuse();

    return { names: () => createInterface({ input: process.stdin }), workers };
  }

  const [prefix = "", first = "", count = "", atOnce = "", source] = rest;
  const [from = 0, n = 0, workers = 0] = counts([first, count, atOnce]);
  const wellFormed = verb === "create" ? rest.length === 4 : verb === "fork" && rest.length === 5 && source !== "";

  if (!wellFormed || prefix === "" || !Number.isSafeInteger(from + n) || !(workers >= 1)) refuse();

  return {
    names: async function* () {
      for (let i = from; i < from + n; i++) yield `${prefix}${i}`;
    },
    workers,
  };
}

if (ns === "") refuse();

const { names, workers } = plan();
const client = createClient<Registry>(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");
const handle = client.namespace.getOrCreate([ns]);
const source = rest[4] ?? "";
let failed = 0;

async function one(name: string): Promise<[string, string]> {
  if (verb === "create") return [(await handle.create(name)).token, "-"];

  if (verb === "fork") {
    const out = await handle.fork(source, name);

    return [out.token, String(out.forkMs)];
  }

  await handle.delete(name);

  return ["deleted", "-"];
}

const say = (line: string) => new Promise((done) => process.stdout.write(`${line}\n`, done));

async function worker(queue: AsyncIterator<string>) {
  for (let next = await queue.next(); !next.done; next = await queue.next()) {
    const name = next.value.trim();

    if (name === "") continue;

    const t = performance.now();

    try {
      const [answer, serverMs] = await one(name);

      await say(`${name} ${answer} ${Math.round(performance.now() - t)} ${serverMs}`);
    } catch (e) {
      failed++;
      await say(`${name} - ${e instanceof Error ? e.message.replaceAll(/\s+/g, "_") : "error"}`);
    }
  }
}

const queue = names()[Symbol.asyncIterator]();

await Promise.all(Array.from({ length: workers }, () => worker(queue)));

process.exit(failed === 0 ? 0 : 1);
