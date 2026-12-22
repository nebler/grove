import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "rivetkit/client";
import type { Registry } from "./host.js";

const ENGINE_PORT_OFFSETS = [0, 1, 10];
const PORTS_PER_ENGINE = 20;

async function isFree(port: number): Promise<boolean> {
  const server = createServer().listen(port, "127.0.0.1");

  try {
    await once(server, "listening");

    return true;
  } catch {
    return false;
  } finally {
    server.close();
  }
}

async function freeEnginePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + PORTS_PER_ENGINE * randomInt(1_000);
    const free = await Promise.all(ENGINE_PORT_OFFSETS.map((offset) => isFree(port + offset)));

    if (free.every(Boolean)) return port;
  }
}

export async function engineHost() {
  const dir = await mkdtemp(join(tmpdir(), "grove-fleet-"));
  const enginePort = await freeEnginePort();

  const start = async (env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "host.ts")], {
      cwd: import.meta.dirname,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env, RIVET_ENDPOINT: "", RIVETKIT_STORAGE_PATH: join(dir, "engine"), RIVET_RUN_ENGINE_PORT: String(enginePort), RIVET_RUN_SERVICES: "0" },
    });

    const exited = once(child, "exit");

    const printed = await new Promise<string>((started, failed) => {
      let out = "";
      let errors = "";

      child.stderr.on("data", (d: Buffer) => {
        errors = (errors + d.toString()).slice(-2000);
      });

      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();

        const line = /^started (\{.*\})$/m.exec(out);

        if (line?.[1]) started(line[1]);
      });
      void exited.then(() => failed(new Error(`the host exited before it started: ${out}${errors}`)));
    });

    // SAFETY: the child prints its engine as JSON.
    const engine = JSON.parse(printed) as { endpoint: string; namespace: string; token: string };
    const client = createClient<Registry>(engine);

    return {
      engine,
      client,
      exited,
      stop: async () => {
        await client.dispose();
        child.stdin.end();
        await exited;
      },
    };
  };

  return { dir, start, remove: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}
