import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LIMITS, toArtifactsError } from "grove-artifacts";
import { BusyError, minBudget } from "grove-store";
import { RivetError } from "rivetkit";
import { ConfigError, DEFAULT_REQUEST_MEMORY_MIB, createAdmission, requestMemoryBytes } from "../src/admission.js";
import { rivetHost, sealRepo } from "../src/namespace.js";
import { createRegistry } from "../src/registry.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SERVER = fileURLToPath(new URL("../src/server.ts", import.meta.url));

describe("rivet process admission", () => {
  it("parses GROVE_REQUEST_MEMORY_MIB with a default for an 8 GB host and refuses values below the largest request", () => {
    const minMiB = Math.ceil(minBudget(LIMITS) / 2 ** 20);

    assert.equal(DEFAULT_REQUEST_MEMORY_MIB, 3072);
    assert.equal(minMiB, 800);
    assert.equal(requestMemoryBytes(undefined), 3072 * 2 ** 20);
    assert.equal(requestMemoryBytes("   "), 3072 * 2 ** 20);
    assert.equal(requestMemoryBytes(String(minMiB)), minMiB * 2 ** 20);
    assert.equal(requestMemoryBytes("2048"), 2048 * 2 ** 20);

    for (const bad of ["0", "-512", "abc", "Infinity", "NaN", "512", String(minMiB - 1)]) {
      assert.throws(() => requestMemoryBytes(bad), ConfigError, bad);
    }

    assert.equal(createAdmission("2048").budget, 2048 * 2 ** 20);
    assert.ok(createRegistry("2048"));
  });

  it("does not fail on import with a bad setting, and fails server start with one clear line", () => {
    const imported = spawnSync(
      "npx",
      ["tsx", "-e", 'import("./packages/rivet/src/registry.ts").then(() => console.log("ok"))'],
      { cwd: ROOT, env: { ...process.env, GROVE_REQUEST_MEMORY_MIB: "bogus" }, encoding: "utf8" },
    );

    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout.trim(), "ok");

    for (const bad of ["bogus", "500"]) {
      const started = spawnSync(
        "npx",
        ["tsx", SERVER],
        { cwd: ROOT, env: { ...process.env, GROVE_REQUEST_MEMORY_MIB: bad }, encoding: "utf8" },
      );

      assert.equal(started.status, 1, bad);
      assert.match(started.stderr, /GROVE_REQUEST_MEMORY_MIB/, bad);
      assert.ok(!started.stderr.includes("at requestMemoryBytes"), `expected one clear line without stack trace: ${started.stderr}`);
    }
  });

  it("translates a busy seal RivetError back into BusyError and fails a busy clone once without retrying", async () => {
    const busyRpc = new RivetError("user", "UPSTREAM_UNAVAILABLE", "server busy, try again");

    await assert.rejects(
      sealRepo({ seal: () => Promise.reject(busyRpc) }, { readOnly: false, defaultBranchOnly: true }),
      (e: Error) => e instanceof BusyError && toArtifactsError(e).code === "UPSTREAM_UNAVAILABLE",
    );

    let cloneCalls = 0;

    const host = rivetHost(
      {
        get: () => ({
          resolve: () => Promise.resolve("src-id"),
          seal: () => Promise.reject(busyRpc),
          fetch: () => {
            cloneCalls++;

            return Promise.resolve(new Response("server busy, try again", { status: 503 }));
          },
          info: () => Promise.resolve({}),
          destroy: () => Promise.resolve(true),
        }),
        getOrCreate: () => ({
          resolve: () => Promise.resolve("id"),
          seal: () => Promise.resolve(),
          fetch: () => Promise.resolve(new Response(null, { status: 204 })),
          info: () => Promise.resolve({}),
          destroy: () => Promise.resolve(true),
        }),
        fork: () => Promise.resolve({}),
      },
      "ns",
    );

    await assert.rejects(
      host.fork("src", "dst", { readOnly: false, defaultBranchOnly: true }),
      (e: Error) => e instanceof BusyError && toArtifactsError(e).code === "UPSTREAM_UNAVAILABLE",
    );

    await assert.rejects(
      host.clone("src", "dst", { readOnly: false, defaultBranchOnly: false }),
      (e: Error) => e instanceof BusyError && toArtifactsError(e).code === "UPSTREAM_UNAVAILABLE",
    );
    assert.equal(cloneCalls, 1);
  });
});
