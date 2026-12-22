import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { groveHost } from "./served-grove.js";
import { gitHost } from "./served-git.js";
import type { Served } from "./served.js";

const [system = "", dir = "", roundTripMs = "0"] = process.argv.slice(2);
const host = system === "git" ? gitHost(dir) : groveHost(dir, Number(roundTripMs));
const repositories = new Map<string, Promise<Served>>();
const requests: { statements: number }[] = [];

function checkStore() {
  const root = new URL("../../../../", import.meta.url).href;

  if (!import.meta.resolve("grove-store").startsWith(root)) throw new Error(`grove-store resolves outside ${root}`);
}

function repository(name: string): Promise<Served> {
  const opened = repositories.get(name) ?? host.open(name);

  repositories.set(name, opened);

  return opened;
}

async function measured<T>(served: Served, work: () => Promise<T>) {
  const before = served.statements();
  const t = performance.now();

  try {
    const value = await work();

    return { ms: performance.now() - t, statements: served.statements() - before, value };
  } catch (e) {
    return { ms: performance.now() - t, statements: served.statements() - before, error: e instanceof Error ? e.message : String(e) };
  }
}

async function control(served: Served, op: string, query: URLSearchParams) {
  switch (op) {
    case "read": return measured(served, () => served.read(query.get("commit") ?? "", query.get("path") ?? ""));
    case "collect": return measured(served, () => served.collect());
    case "restart": return served.restart();
    case "stored": return served.storedBytes();
    case "requests": return requests.splice(0);
    case "memory-open": return host.memory.open();
    case "memory-close": return host.memory.close();
    default: throw new Error(`no such operation: ${op}`);
  }
}

async function answer(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const [, name = "", rest = "", op = ""] = url.pathname.split("/");
  const served = await repository(name.replace(/\.git$/, ""));

  if (rest === "bench") {
    res.end(JSON.stringify(await control(served, op, url.searchParams) ?? null));

    return;
  }

  const before = served.statements();

  await served.answer(req, res);
  requests.push({ statements: served.statements() - before });
}

if (system === "grove") checkStore();

const server = createServer((req, res) => {
  void answer(req, res).catch((e: Error) => {
    console.error(e);
    res.destroy();
  });
});

server.keepAliveTimeout = 0;

server.requestTimeout = 0;

server.listen(0, "127.0.0.1", () => {
  // SAFETY: a TCP server's address is an AddressInfo once it listens.
  const { port } = server.address() as AddressInfo;

  console.log(port);
});

process.stdin.resume().on("end", () => process.exit(0));
