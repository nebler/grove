// The demo, against server.ts: deploys the starter app, deploys a changed version, shows history
// and what changed, rolls back, remixes it under a new id and requests each app, printing the time
// of every step. Usage: tsx demo.ts [app id]  (DEMO_URL, default http://127.0.0.1:8797)
const BASE = process.env.DEMO_URL ?? "http://127.0.0.1:8797";
const APP = process.argv[2] ?? `demo-${Date.now().toString(36)}`;

interface Release {
  release: string;
  buildId: string;
  source: string | null;
  active: boolean;
}

async function call<T>(method: "GET" | "POST", path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { method });
  const body = await res.text();

  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${body.slice(0, 500)}`);

  // SAFETY: server.ts answers these paths with JSON of the shape each caller names.
  return JSON.parse(body) as T;
}

/** Prints a step's name, its time and what it gave. */
async function step<T>(name: string, fn: () => Promise<T>, show: (r: T) => string): Promise<T> {
  const t = performance.now();
  const r = await fn();

  console.log(`${String(Math.round(performance.now() - t)).padStart(7)} ms  ${name}: ${show(r)}`);

  return r;
}

/** An app's answer at /apps/<id>/. */
async function request(app: string): Promise<string> {
  const res = await fetch(`${BASE}/apps/${app}/`);

  return `${res.status} ${(await res.text()).slice(0, 120)}`;
}

/** Requests the app until it answers with `expect`: how long a rollback takes to be served, through the watch. */
async function until(app: string, expect: string): Promise<string> {
  for (let tries = 0; tries < 100; tries++) {
    const got = await request(app);

    if (got.includes(expect)) return `${got} (after ${tries + 1} requests)`;

    await new Promise((r) => setTimeout(r, 100));
  }

  throw new Error(`${app} never answered ${expect}`);
}

const short = (id: string | null) => id?.slice(0, 10) ?? "none";
const list = (h: Release[]) => h.map((r) => `${short(r.release)}${r.active ? " (active)" : ""} source ${short(r.source)}`).join(", ");

console.log(`app ${APP} on ${BASE}`);

const v1 = await step("deploy the starter app (save source, build, publish)", () => call<{ release: string; saveMs: number; deployMs: number }>("POST", `/api/apps/${APP}/deploy`), (r) => `release ${short(r.release)}, source saved in ${r.saveMs} ms`);

await step("request it", () => request(APP), (r) => r);

await step("request it again", () => request(APP), (r) => r);

const v2 = await step("deploy a changed version", () => call<{ release: string; saveMs: number }>("POST", `/api/apps/${APP}/deploy`), (r) => `release ${short(r.release)}`);

await step("request it", () => until(APP, "version 2"), (r) => r);

await step("history", () => call<{ history: Release[] }>("GET", `/api/apps/${APP}`), (r) => list(r.history));

await step("what changed from the first release to the second", () => call<{ changes: { path: string; status: string }[] }>("GET", `/api/apps/${APP}/changes?from=${v1.release}&to=${v2.release}`), (r) => r.changes.map((c) => `${c.path} ${c.status}`).join(", "));

await step("roll back to the first release", () => call<{ release: string }>("POST", `/api/apps/${APP}/rollback?release=${v1.release}`), (r) => `active ${short(r.release)}`);

await step("request it until the first release answers (the watch reloads it)", () => until(APP, "Hello from Dynamic Apps"), (r) => r);

await step("history", () => call<{ history: Release[] }>("GET", `/api/apps/${APP}`), (r) => list(r.history));

const remix = await step("remix it under a new id (Rivet's fork of its actor)", () => call<{ app: string }>("POST", `/api/apps/${APP}/remix`), (r) => r.app);

await step("request the remix (no build)", () => request(remix.app), (r) => r);

await step("request the original", () => request(APP), (r) => r);

await step("deploy a version of the remix only", () => call<{ release: string }>("POST", `/api/apps/${remix.app}/deploy`), (r) => `release ${short(r.release)}`);

await step("request the remix", () => until(remix.app, "version 3"), (r) => r);

await step("request the original", () => request(APP), (r) => r);

await step("memory of the server", () => call<{ rssMB: number; heapMB: number }>("GET", "/api/diag"), (r) => `rss ${r.rssMB} MiB, heap ${r.heapMB} MiB`);
