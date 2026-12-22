import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { Host, MemoryWindow, Served } from "./served.js";
import { GIT_ENV, git } from "./workload.js";

const exec = promisify(execFile);
const HEAD_END = Buffer.from("\r\n\r\n");

class ChildMemory implements MemoryWindow {
  readonly #file: string;
  #open = false;

  constructor(dir: string) {
    this.#file = join(dir, "git-memory");
  }

  open() {
    rmSync(this.#file, { force: true });
    this.#open = true;
  }

  close(): number {
    this.#open = false;

    const text = existsSync(this.#file) ? readFileSync(this.#file, "utf8") : "";
    const found = [...text.matchAll(process.platform === "linux" ? /^(\d+)$/gm : /(\d+)\s+maximum resident set size/g)].map((m) => Number(m[1]));

    return Math.max(0, ...found) / (process.platform === "linux" ? 1024 : 2 ** 20);
  }

  command(args: string[]): [string, string[]] {
    if (!this.#open) return ["git", args];

    return ["/usr/bin/time", [...(process.platform === "linux" ? ["-f", "%M"] : ["-l"]), "-a", "-o", this.#file, "git", ...args]];
  }
}

async function answerFrom(root: string, memory: ChildMemory, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const header = (name: string) => String(req.headers[name] ?? "");
  const [file, args] = memory.command(["http-backend"]);

  const child = spawn(file, args, { stdio: ["pipe", "pipe", "inherit"], env: {
    ...GIT_ENV, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "bench", REMOTE_ADDR: "127.0.0.1",
    REQUEST_METHOD: req.method ?? "GET", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: header("content-type"),
    CONTENT_LENGTH: header("content-length"), HTTP_CONTENT_ENCODING: header("content-encoding"), GIT_PROTOCOL: header("git-protocol"),
  } });

  const sent = pipeline(req, child.stdin).catch(() => undefined);
  let head: Buffer | null = Buffer.alloc(0);

  for await (const part of child.stdout) {
    let body = Buffer.from(part);

    if (head !== null) {
      head = Buffer.concat([head, body]);

      const end = head.indexOf(HEAD_END);

      if (end < 0) continue;

      const fields = head.toString("latin1", 0, end).split("\r\n").map((l): [string, string] => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]);
      const status = fields.find(([name]) => name === "Status")?.[1];

      res.writeHead(status === undefined ? 200 : Number.parseInt(status, 10), Object.fromEntries(fields.filter(([name]) => name !== "Status")));
      body = head.subarray(end + HEAD_END.length);
      head = null;
    }

    if (body.length && !res.write(body)) await new Promise((resolve) => res.once("drain", resolve));
  }

  await sent;
  res.end();
}

async function served(dir: string, name: string, memory: ChildMemory): Promise<Served> {
  const repository = join(dir, `${name}.git`);

  await git("init", "-q", "--bare", "-b", "main", repository);
  await git("-C", repository, "config", "http.receivepack", "true");
  await git("-C", repository, "config", "receive.autogc", "false");

  return {
    answer: (req, res) => answerFrom(dir, memory, req, res),
    async read(commit, path) {
      const { stdout } = await exec("git", ["-C", repository, "cat-file", "blob", `${commit}:${path}`], { env: GIT_ENV, encoding: "buffer", maxBuffer: 2 ** 30 });

      return stdout.length;
    },
    async collect() {
      const [file, args] = memory.command(["-C", repository, "gc", "--quiet"]);

      await exec(file, args, { env: GIT_ENV });

      return { again: false };
    },
    restart: async () => undefined,
    async storedBytes() {
      return Number.parseInt((await exec("du", ["-sk", repository])).stdout, 10) * 1024;
    },
    statements: () => 0,
  };
}

export function gitHost(dir: string): Host {
  const memory = new ChildMemory(dir);

  return { memory, open: (name) => served(dir, name, memory) };
}
