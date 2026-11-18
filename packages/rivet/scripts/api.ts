// Calls the API from the command line: tsx scripts/api.ts <namespace> <action> [JSON args...]
// Repo actions: tsx scripts/api.ts <namespace>/<repo> <action> [JSON args...]
// A handle held to one incarnation (from the namespace's repoId): <namespace>/<repo>@<id>
// Bytes print as text; B64=1 prints them as base64, and bytes inside a result always are.
// Whether a namespace's actor exists, making none: tsx scripts/api.ts <namespace> exists
import { RivetError } from "rivetkit";
import { createClient } from "rivetkit/client";
import type { registry } from "../src/registry.js";

const client = createClient<typeof registry>(process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420");
const [target = "", name = "", ...rest] = process.argv.slice(2);

/** A JSON argument, or the word itself when it isn't JSON (a repo name). */
function argument(a: string): string | number | boolean | null | object {
  try {
    return JSON.parse(a);
  } catch {
    return a;
  }
}

const args = rest.map(argument);

/** A repo's actor is keyed by its incarnation's id, which its namespace gives for its name. */
async function repoHandle(ns: string, repo: string) {
  return client.repo.get([ns, await client.namespace.getOrCreate([ns]).repoId(repo)]);
}

const [ns = "", repoAt] = target.split("/");
const [repo, id] = repoAt === undefined ? [undefined, undefined] : repoAt.split("@");

if (repo === undefined && name === "exists") {
  const found = await client.namespace.get([ns]).resolve().then(() => true, () => false);

  console.log(found);
  process.exit(0);
}

const handle = repo === undefined ? client.namespace.getOrCreate([ns]) : id === undefined ? await repoHandle(ns, repo) : client.repo.get([ns, id]);

// TIMES=n makes the same call n times at once (to test what happens when calls race).
const times = Number(process.env.TIMES ?? 1);

function describe(e: Error) {
  return RivetError.isRivetError(e) ? { group: e.group, code: e.code, message: e.message, metadata: e.metadata } : { message: e.message };
}

const b64 = process.env.B64 === "1";

// JSON.stringify's replacer: every value of a result passes, objects too; only bytes change.
const bytesAsBase64 = (_: string, v: Uint8Array | string | number | boolean | null) => (v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v);

const results = await Promise.allSettled(Array.from({ length: times }, () => handle.action({ name, args })));

const lines = results.map((r) =>
  // A file's content (read, readBlob) prints as text.
  r.status === "fulfilled"
    ? r.value instanceof Uint8Array ? Buffer.from(r.value).toString(b64 ? "base64" : "utf8") : JSON.stringify(r.value, bytesAsBase64, 2)
    : JSON.stringify({ error: describe(r.reason instanceof Error ? r.reason : new Error(String(r.reason))) }));

// Written whole before the exit: process.exit drops what a pipe hasn't taken yet (a long log).
await new Promise((done) => process.stdout.write(`${lines.join("\n")}\n`, done));

process.exit(results.every((r) => r.status === "fulfilled") ? 0 : 1);
