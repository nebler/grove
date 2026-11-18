// Rivet's Dynamic Apps (@rivet-dev/dynamic-apps-core 0.3.2) with grove-releases as its release
// store: its three hooks are Releases' methods, over a grove instance's app actors. Dynamic Apps
// builds an app and serves it under /apps/<id>/; the API below deploys, shows history and what
// changed, rolls back and remixes, each step timed. page.html drives the same API.
//
// Runs where the grove instance's engine is reachable (RIVET_ENDPOINT); see README.md.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { serve } from "@hono/node-server";
import { createDynamicApps } from "@rivet-dev/dynamic-apps-core";
import { Hono } from "hono";
import { InputError, LimitError, NotFoundError, ConflictError } from "../../packages/store/src/index.js";
import { type PublishOptions, Releases } from "../../packages/releases/src/index.js";
import { RivetHost, RivetWatch, rivetApps } from "../../packages/rivet/src/releases.js";

const ENDPOINT = process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420";
const PORT = Number(process.env.PORT ?? 8797);
const T0 = performance.now();

function log(msg: string, fields: Record<string, string | number | boolean | null> = {}) {
  console.log(JSON.stringify({ t: Math.round(performance.now() - T0), msg, ...fields }));
}

const apps = rivetApps(ENDPOINT);
const releases = new Releases(new RivetHost(apps), new RivetWatch(apps), { maxRequestBytes: 1 << 20, maxResponseBytes: 4 << 20 });

const dynamicApps = createDynamicApps<{ appId: string; release: string }, PublishOptions>({
  publishRelease: (input, options) => releases.publishRelease(input, options),
  loadActiveRelease: (appId) => releases.loadActiveRelease(appId),
  watchActiveRelease: (appId, invalidate) => releases.watchActiveRelease(appId, invalidate),
  // Dynamic Apps worked out a concurrency of 1 in a 2 GB container; two lets a slow request not hold up the rest.
  executor: { executionConcurrency: 2 },
  logger: {
    info: (e) => log("dynamic-apps", { event: JSON.stringify(e).slice(0, 300) }),
    error: (e) => log("dynamic-apps error", { event: JSON.stringify(e).slice(0, 2000) }),
  },
});

const APP_DIR = join(import.meta.dirname, "app");

/** The starter app (app/, with its .npmrc), its message naming `version` from the second on. */
function starter(version: number) {
  const files = Object.fromEntries(readdirSync(APP_DIR, { recursive: true, withFileTypes: true }).flatMap((e) => {
    const path = join(e.parentPath, e.name);

    return e.isFile() ? [[relative(APP_DIR, path), readFileSync(path, "utf8")]] : [];
  }));

  if (version > 1) files["src/index.ts"] = (files["src/index.ts"] ?? "").replace("Hello from Dynamic Apps", `Hello from version ${version}`);

  return files;
}

/** Runs a step and gives its result with its time. */
async function timed<T>(step: string, fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const t = performance.now();
  const result = await fn();
  const ms = Math.round(performance.now() - t);

  log(step, { ms });

  return { result, ms };
}

// History's default is the newest 20; the store gives up to 1,000 per call, more than a demo app has.
const ALL = { limit: 1000 };

const server = new Hono();

server.onError((e, c) => {
  log("error", { message: e.message });

  const status = e instanceof NotFoundError ? 404 : e instanceof InputError || e instanceof LimitError ? 400 : e instanceof ConflictError ? 409 : 500;

  return c.json({ error: e.message }, status);
});

server.get("/", (c) => c.html(readFileSync(join(import.meta.dirname, "page.html"), "utf8")));

/** A deploy under way, or the app's last one, finished. */
interface Deploy {
  version: number;
  startedAt: number;
  done?: { release: string; source: string; saveMs: number; deployMs: number } | { error: string };
}

// One deploy at a time per app: the next version is counted from history, so two at once would
// both be the same version. The page reads this to show a deploy it didn't start (after a reload).
const deploys = new Map<string, Deploy>();

server.get("/api/apps/:app", async (c) => {
  const app = c.req.param("app");
  const history = await releases.history(app, ALL).catch((e: Error) => (e instanceof NotFoundError ? [] : Promise.reject(e)));
  const d = deploys.get(app);

  return c.json({ history, deploy: d === undefined ? null : { version: d.version, runningMs: d.done === undefined ? Math.round(performance.now() - d.startedAt) : null, done: d.done ?? null } });
});

// The next version: one more than the app's releases. The source is saved first, and its commit
// passed through deployApp's options to publishRelease, so a deploy at once can't take its place.
server.post("/api/apps/:app/deploy", async (c) => {
  const app = c.req.param("app");
  const running = deploys.get(app);

  if (running !== undefined && running.done === undefined) return c.json({ error: `version ${running.version} of ${app} is still deploying (for ${Math.round((performance.now() - running.startedAt) / 1000)} s)` }, 409);

  const d: Deploy = { version: 0, startedAt: performance.now() };

  deploys.set(app, d);

  try {
    d.version = (await releases.history(app, ALL).catch((e: Error) => (e instanceof NotFoundError ? [] : Promise.reject(e)))).length + 1;

    const files = starter(d.version);
    const save = await timed(`save source of ${app} v${d.version}`, () => releases.saveSource(app, files, `v${d.version}`));
    const deploy = await timed(`deploy ${app} v${d.version} (build and publish)`, () => dynamicApps.deployApp({ appId: app, files }, { source: save.result }));

    d.done = { release: deploy.result.release, source: save.result, saveMs: save.ms, deployMs: deploy.ms };

    return c.json({ version: d.version, ...d.done });
  } catch (e) {
    d.done = { error: e instanceof Error ? e.message : String(e) };
    throw e;
  }
});

server.get("/api/apps/:app/changes", async (c) => {
  const { result, ms } = await timed("changes", () => releases.changes(c.req.param("app"), c.req.query("from") ?? "", c.req.query("to") ?? ""));

  return c.json({ changes: result, ms });
});

// To the release given, or else the one before the active one.
server.post("/api/apps/:app/rollback", async (c) => {
  const app = c.req.param("app");
  const history = await releases.history(app, ALL);
  const at = history.findIndex((r) => r.active);
  const to = c.req.query("release") ?? history[at + 1]?.release;
  // Versions count from the oldest release, as the page shows them.
  const version = (release: string) => history.length - history.findIndex((r) => r.release === release);

  if (history.length === 0) return c.json({ error: `${app} has no releases yet` }, 400);

  if (to === undefined) return c.json({ error: `v${version(history[at]?.release ?? "")} is the oldest release of ${app}: there is none before it` }, 400);

  if (to === history[at]?.release) return c.json({ error: `v${version(to)} is already the active release of ${app}` }, 409);

  const { ms } = await timed(`rollback ${app}`, () => releases.rollback(app, to));

  return c.json({ release: to, version: history.some((r) => r.release === to) ? version(to) : null, ms });
});

server.post("/api/apps/:app/remix", async (c) => {
  const app = c.req.param("app");
  const to = c.req.query("to") ?? `${app.slice(0, 50)}-remix-${Date.now().toString(36).slice(-5)}`;
  const { ms } = await timed(`remix ${app} as ${to}`, () => releases.remix(app, to));

  return c.json({ app: to, ms });
});

server.get("/api/diag", (c) => {
  const m = process.memoryUsage();

  return c.json({ rssMB: Math.round(m.rss / 2 ** 20), heapMB: Math.round(m.heapUsed / 2 ** 20), dynamicApps: dynamicApps.diagnostics() });
});

server.route("/apps", dynamicApps.appsRouter);

serve({ fetch: server.fetch, port: PORT, hostname: "0.0.0.0" }, () => log("listening", { port: PORT, endpoint: ENDPOINT.replace(/\/\/[^@]*@/, "//") }));
