import assert from "node:assert/strict";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Repository } from "grove-store";
import { Git } from "grove-store/testing";
import { gitHttp } from "../src/git-http.js";

export async function served(repo: Repository): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];

    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const headers = new Headers();

      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);

      const init: RequestInit = req.method === "POST" ? { method: "POST", headers, body: Buffer.concat(parts) } : { method: req.method ?? "GET", headers };

      void gitHttp(repo, new Request(`http://localhost${req.url ?? "/"}`, init), { read: true, write: true }).then(async ({ response }) => {
        res.writeHead(response.status, Object.fromEntries(response.headers));

        if (response.body) for await (const chunk of response.body) res.write(chunk);

        res.end();
      });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  // SAFETY: a TCP server's address is an AddressInfo once it listens.
  const { port } = server.address() as AddressInfo;

  return { url: `http://127.0.0.1:${port}/ns/repo.git`, server };
}

export async function clonesWhole(repo: Repository, tip: string) {
  const { url, server } = await served(repo);
  const clone = new Git();

  try {
    await clone.runAsync("clone", "-q", "--bare", url, `${clone.dir}/c.git`);
    await clone.runAsync("-C", `${clone.dir}/c.git`, "fsck", "--full", "--strict", "--no-dangling");
    assert.equal(await clone.runAsync("-C", `${clone.dir}/c.git`, "rev-parse", "main"), tip);
  } finally {
    clone.remove();
    await new Promise((r) => server.close(r));
  }
}
