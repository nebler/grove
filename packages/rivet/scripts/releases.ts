// grove-releases on this instance, from the command line (scripts/e2e.sh): tsx scripts/releases.ts <command> <app> [args...]
//   source <app> <path>=<text>...   saves the app's source; prints the commit
//   publish <app> <text|N MiB> [source]   publishes an artifact of that text, or of N MiB of random bytes
//   load <app>                       the active release: its id, size and SHA-256
//   history <app> | rollback <app> <release> | changes <app> <from> <to> | remix <from> <to>
//   watch <app> <n>                  prints "ready" once subscribed, then "changed" n times after it, and exits
//   drop <app>                       a watcher whose connection (through a proxy here) is cut while a publish
//                                    moves `active`: how often it was told while away, and after it reconnected
//   gc <app>                         the app actor's gc
//   verify <app>                     reads every release's artifact: how many there are, and whether each is whole
// Each prints one JSON line with the step's time in ms; an error prints {"error"} and exits 1.
import { createHash, randomBytes } from "node:crypto";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { type Artifact, Releases } from "grove-releases";
import { createClient } from "rivetkit/client";
import type { registry } from "../src/registry.js";
import { RivetHost, RivetWatch, rivetApps } from "../src/releases.js";

const ENDPOINT = process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:6420";
const apps = rivetApps(ENDPOINT);
const host = new RivetHost(apps);
const releases = new Releases(host, new RivetWatch(apps), { maxRequestBytes: 1 << 20, maxResponseBytes: 8 << 20 });
const [command = "", app = "", ...rest] = process.argv.slice(2);

function artifact(spec: string): Artifact {
  const mib = /^(\d+) MiB$/.exec(spec);
  const bytes = mib ? new Uint8Array(randomBytes(Number(mib[1]) << 20)) : new TextEncoder().encode(spec);

  return { format: "dynamic-apps-direct-v2", entrypoint: "direct-v2/main.mjs", hash: sha256(bytes), bytes, byteLength: bytes.length, usesRivetKit: false };
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function run(): Promise<object> {
  switch (command) {
    case "source":
      return { commit: await releases.saveSource(app, Object.fromEntries(rest.map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]))) };

    case "publish": {
      const [spec = "", source] = rest;
      const a = artifact(spec);
      const t = performance.now();
      const { release } = await releases.publishRelease({ appId: app, buildId: `build-${a.hash.slice(0, 12)}`, artifact: a, createdAt: Date.now() }, source === undefined ? undefined : { source });

      return { release, bytes: a.byteLength, sha256: a.hash, ms: Math.round(performance.now() - t) };
    }

    case "load": {
      const t = performance.now();
      const r = await releases.loadActiveRelease(app);
      const ms = Math.round(performance.now() - t);

      return r === undefined ? { release: null, ms } : { release: r.release, bytes: r.artifact.bytes.length, sha256: sha256(r.artifact.bytes), hashOk: sha256(r.artifact.bytes) === r.artifact.hash, text: r.artifact.bytes.length < 200 ? Buffer.from(r.artifact.bytes).toString() : null, ms };
    }

    case "history":
      return { history: await releases.history(app) };

    case "rollback":
      await releases.rollback(app, rest[0] ?? "");

      return { ok: true };

    case "changes":
      return { changes: await releases.changes(app, rest[0] ?? "", rest[1] ?? "") };

    case "remix": {
      const t = performance.now();

      await releases.remix(app, rest[0] ?? "");

      return { ok: true, ms: Math.round(performance.now() - t) };
    }

    case "watch": {
      let left = Number(rest[0] ?? 1);
      let ready = false;

      await new Promise<void>((done) => {
        void releases.watchActiveRelease(app, () => {
          // A watch calls `changed` when it connects; only the moves after "ready" are counted.
          console.log(JSON.stringify({ changed: true, ready, at: Date.now() }));

          if (ready && --left === 0) done();
        }).then(() => {
          ready = true;
          console.log(JSON.stringify({ ready: true }));
        });
      });

      return { done: true };
    }

    case "drop":
      return drop();

    case "verify": {
      const repo = await host.open(app, false);
      let whole = 0;
      const history = await releases.history(app);

      for (const r of history) {
        const bytes = await repo?.read(r.release, "artifact");

        if (bytes && sha256(bytes) === r.hash) whole++;
      }

      return { releases: history.length, whole };
    }

    case "gc":
      // The gc action isn't one the host uses, so it isn't on AppActors' handle.
      return { gc: await createClient<typeof registry>(ENDPOINT).app.get([app]).gc() };

    default:
      throw new Error(`unknown command ${command}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A watcher connected through a proxy of the engine's port; the proxy closes, a publish lands, the proxy opens again. */
async function drop() {
  const engine = new URL(ENDPOINT);
  const sockets = new Set<Socket>();

  const proxy = createServer((client) => {
    const upstream = connect(Number(engine.port), engine.hostname);

    for (const [a, b] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(a);
      a.pipe(b);
      a.on("error", () => b.destroy());
      a.on("close", () => {
        sockets.delete(a);
        b.destroy();
      });
    }
  });

  const listen = (port: number) => new Promise<void>((r) => proxy.listen(port, "127.0.0.1", r));

  await listen(0);

  // SAFETY: a server listening on a TCP port has an AddressInfo for its address.
  const { port } = proxy.address() as AddressInfo;
  const via = new URL(ENDPOINT);

  via.hostname = "127.0.0.1";
  via.port = String(port);

  let changes = 0;
  const unsubscribe = await new RivetWatch(rivetApps(via.href)).watch(app, () => changes++);
  const atOpen = changes;

  proxy.close();

  for (const s of sockets) s.destroy();

  await sleep(1000);
  await releases.publishRelease({ appId: app, buildId: "while-away", artifact: artifact(`while away ${Date.now()}`), createdAt: Date.now() });
  await sleep(3000);

  const away = changes - atOpen;
  const t = performance.now();

  await listen(port);

  while (changes === atOpen + away && performance.now() - t < 60_000) await sleep(100);

  const result = { atOpen, away, afterReconnect: changes - atOpen - away, reconnectMs: Math.round(performance.now() - t) };

  unsubscribe();
  proxy.close();

  return result;
}

let out: string;
let code = 0;

try {
  out = JSON.stringify(await run());
} catch (e) {
  const err = e instanceof Error ? e : new Error(String(e));

  out = JSON.stringify({ error: { name: err.constructor.name, message: err.message } });
  code = 1;
}

await new Promise((done) => process.stdout.write(`${out}\n`, done));

process.exit(code);
