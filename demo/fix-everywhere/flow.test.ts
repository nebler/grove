import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { promisify } from "node:util";
import { FIXED, HOLED, OWN_NOTES, appsOf, notesPath } from "./apps.js";
import type { History } from "./wall.js";

const COUNT = 45;
const dir = await mkdtemp(join(tmpdir(), "fix-everywhere-"));
const apps = appsOf(COUNT);
const own = apps.filter((app) => app.notes === "own");
const moved = apps.filter((app) => app.notes === "moved");
const run = promisify(execFile);

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  server.close();

  if (address === null || !(address instanceof Object)) throw new Error("no port");

  return address.port;
}

async function start() {
  const port = await freePort();
  const env = { ...process.env, APPS: String(COUNT), DEMO_PORT: String(port), RIVETKIT_STORAGE_PATH: join(dir, "engine"), RIVET_RUN_ENGINE_PORT: String(await freePort()) };
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], { cwd: import.meta.dirname, env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");

  for await (const chunk of child.stdout) if (String(chunk).includes("are ready")) break;

  return {
    url: `http://127.0.0.1:${port}`,
    stop: async () => {
      child.kill("SIGTERM");
      await exited;
    },
  };
}

let demo = await start();

after(async () => {
  await demo.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const post = async (what: string, headers: Record<string, string> = {}) => fetch(`${demo.url}/api/${what}`, { method: "POST", headers });

const notesIn = async (name: string, path: string) => (await fetch(`${demo.url}/app/${name}/${path}`)).text();

const allNotes = () => Promise.all(apps.map((app) => notesIn(app.name, notesPath(app))));

const messages = async (name: string) => {
  // SAFETY: the demo server answers with a History as JSON.
  const { commits } = await (await fetch(`${demo.url}/api/history?app=${name}`)).json() as History;

  return commits.map((c) => c.message);
};

const expected = (shared: string) => apps.map((app) => (app.notes === "own" ? OWN_NOTES : shared));

it("one call fixes the file in every app that has it, wherever it was moved to, and leaves the app whose owner rewrote it", { timeout: 60_000 }, async () => {
  assert.deepEqual({ notes: await allNotes(), own: own.length, moved: moved.length }, { notes: expected(HOLED), own: 1, moved: 1 });

  const { has, count, failed } = await (await post("fix")).json();

  assert.deepEqual({ has, count, failed, notes: await allNotes() }, { has: COUNT, count: COUNT - own.length, failed: [], notes: expected(FIXED) });

  for (const { name } of moved) assert.deepEqual(await messages(name), ["Security fix: show visitors' notes as text", "Tidy up the folders", "Choose the colors", `Make it ${apps.find((a) => a.name === name)?.title}`, "A small website"]);

  for (const { name } of own) assert.equal((await messages(name))[0], "Say who wrote each note");
});

it("git clones a fixed app with its history, and cannot push to it", { timeout: 60_000 }, async () => {
  const name = apps[0]?.name ?? "";
  const clone = join(dir, "clone");
  const git = async (...args: string[]) => (await run("git", args, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();

  await git("clone", "-q", `${demo.url}/git/${name}.git`, clone);
  await git("-C", clone, "fsck", "--full", "--strict");
  assert.deepEqual({ log: (await git("-C", clone, "log", "--format=%s")).split("\n"), notes: await readFile(join(clone, "lib/notes.js"), "utf8") }, { log: await messages(name), notes: FIXED });
  await assert.rejects(git("-C", clone, "push", "-q", "origin", "HEAD:main"));
});

it("another site cannot start the fix, and a fix asked for while one runs is refused", { timeout: 60_000 }, async () => {
  assert.equal((await post("reopen", { origin: "http://elsewhere.test" })).status, 403);

  const both = await Promise.all([post("reopen"), post("reopen")]);

  assert.deepEqual({ statuses: both.map((r) => r.status).toSorted(), notes: await allNotes() }, { statuses: [200, 409], notes: expected(HOLED) });
});

it("a restart keeps every app, and the fix still finds them", { timeout: 60_000 }, async () => {
  await demo.stop();
  demo = await start();
  assert.deepEqual(await allNotes(), expected(HOLED));

  const { count } = await (await post("fix")).json();

  assert.deepEqual({ count, notes: await allNotes() }, { count: COUNT - own.length, notes: expected(FIXED) });
});
