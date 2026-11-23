import { createClient } from "rivetkit/client";
import type { Registry } from "../src/registry.js";

const USAGE = "usage: npx tsx scripts/many.ts create|fork|delete <namespace> <name prefix> <from> <count> <at once> [fork source]";

const [verb = "", ns = "", prefix = "", from = "", count = "", atOnce = "", source = ""] = process.argv.slice(2);
const numbers = [from, count, atOnce].map(Number);

if (!["create", "fork", "delete"].includes(verb) || ns === "" || prefix === "" || !numbers.every(Number.isSafeInteger) || (verb === "fork" && source === "")) {
  console.error(USAGE);
  process.exit(2);
}

const [first = 0, n = 0, workers = 1] = numbers;
const client = createClient<Registry>(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");
const handle = client.namespace.getOrCreate([ns]);
const lines: string[] = [];
let next = first;

async function one(name: string): Promise<[string, string]> {
  if (verb === "create") return [(await handle.create(name)).token, "-"];

  if (verb === "fork") {
    const out = await handle.fork(source, name);

    return [out.token, String(out.forkMs)];
  }

  await handle.delete(name);

  return ["deleted", "-"];
}

async function worker() {
  while (next < first + n) {
    const name = `${prefix}${next++}`;
    const t = performance.now();

    try {
      const [answer, serverMs] = await one(name);

      lines.push(`${name} ${answer} ${Math.round(performance.now() - t)} ${serverMs}`);
    } catch (e) {
      lines.push(`${name} - ${e instanceof Error ? e.message.replaceAll(/\s+/g, "_") : "error"}`);
    }
  }
}

await Promise.all(Array.from({ length: workers }, worker));

await new Promise((done) => process.stdout.write(`${lines.join("\n")}\n`, done));

process.exit(0);
