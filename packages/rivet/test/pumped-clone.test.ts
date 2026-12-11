import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, type Server, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PUMPED_BUFFER_BYTES } from "../src/pumped.js";

const START = fileURLToPath(new URL("../src/start.ts", import.meta.url));
const CLIENT = import.meta.resolve("rivetkit/client");
const BLOB_BYTES = 3 * PUMPED_BUFFER_BYTES;
const CLONES = 3;
const SLOW_PAUSE_MS = 25;
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_TERMINAL_PROMPT: "0" };

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "buffer", maxBuffer: 2 * BLOB_BYTES })).stdout;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");

  await once(server, "listening");

  // SAFETY: a server listening on a TCP host and port has an AddressInfo address.
  const { port } = server.address() as AddressInfo;

  server.close();

  return port;
}

async function slowReader(port: number): Promise<Server> {
  const server = createServer((client) => {
    const upstream = connect(port, "127.0.0.1");

    client.pipe(upstream);
    upstream.on("data", (d: Buffer) => {
      upstream.pause();
      client.write(d, () => void setTimeout(() => upstream.resume(), SLOW_PAUSE_MS));
    });
    upstream.on("end", () => client.end());
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  }).listen(0, "127.0.0.1");

  await once(server, "listening");

  return server;
}

const GROVE = `
  const { startGrove } = await import(${JSON.stringify(START)});
  const { createClient } = await import(${JSON.stringify(CLIENT)});
  const grove = await startGrove(undefined, 0, "127.0.0.1");
  const client = createClient(grove.engine);
  const { token } = await client.namespace.getOrCreate(["pumped"]).create("big");
  console.log("started " + grove.port + " " + token);
  process.stdin.resume();
  process.stdin.on("end", async () => { await client.dispose(); await grove.close(); process.exit(0); });
`;

it("clones through RivetKit of a pack three times the pump's buffer, one read slowly so that the pump waits on its writes, are, by git's reading, the repository pushed", { timeout: 180_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "grove-pumped-"));

  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", GROVE], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, RIVETKIT_STORAGE_PATH: join(dir, "engine"), RIVET_RUN_ENGINE_PORT: String(await freePort()), RIVET_RUN_SERVICES: "0" },
  });

  const exited = once(child, "exit");

  try {
    const [, port, token] = await new Promise<string[]>((started, failed) => {
      let out = "";

      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();

        const line = /^started (\d+) (\S+)$/m.exec(out);

        if (line) started([...line]);
      });
      void exited.then(() => failed(new Error(`grove exited before it started: ${out}`)));
    });

    const remote = `http://x:${token}@127.0.0.1:${port}/pumped/big.git`;
    const slow = await slowReader(Number(port));
    // SAFETY: a server listening on a TCP host and port has an AddressInfo address.
    const slowRemote = `http://x:${token}@127.0.0.1:${(slow.address() as AddressInfo).port}/pumped/big.git`;
    const blob = randomBytes(BLOB_BYTES);
    const src = join(dir, "src");

    await git(dir, "init", "-q", "-b", "main", src);
    await writeFile(join(src, "big.bin"), blob);
    await git(src, "add", "big.bin");
    await git(src, "commit", "-qm", "big");
    await git(src, "push", "-q", remote, "main");

    const clones = Array.from({ length: CLONES }, (_, i) => join(dir, `clone-${i}`));

    await Promise.all(clones.map((c, i) => git(dir, "clone", "-q", i === 0 ? slowRemote : remote, c))).finally(() => slow.close());

    const read = await Promise.all(clones.map(async (c) => ({
      head: (await git(c, "rev-parse", "HEAD")).toString(),
      fsck: (await git(c, "fsck", "--full", "--strict")).toString(),
      blobIntact: (await git(c, "cat-file", "blob", "HEAD:big.bin")).equals(blob),
    })));

    const pushed = { head: (await git(src, "rev-parse", "HEAD")).toString(), fsck: "", blobIntact: true };

    assert.deepEqual(read, clones.map(() => pushed));
  } finally {
    child.stdin.end();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});
