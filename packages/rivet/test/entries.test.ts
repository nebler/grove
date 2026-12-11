import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { exportsOf } from "grove-store/testing";

const SRC = join(import.meta.dirname, "../src");

describe("grove-rivet's entries", () => {
  it("the root exports the registry and its type, a workspace's client, its handle and its remote, and the fork of a workspace with the actors it takes", () => {
    assert.deepEqual(exportsOf("registry.ts", SRC), ["Registry", "WorkspaceActors", "WorkspaceClient", "WorkspaceHandle", "WorkspaceRegistry", "createRegistry", "createWorkspaceRegistry", "forkWorkspace", "workspaceClient", "workspaceRemote"]);
  });

  it("grove-rivet/start exports both starts, what they return, the engine it starts and the caps it gives it, the error a bad configuration throws and the line that names test limits in effect", () => {
    assert.deepEqual(exportsOf("start.ts", SRC), ["ConfigError", "Engine", "Grove", "engineCaps", "startGrove", "startWorkspaces", "testLimitsLine"]);
  });

  it("the Dynamic Apps demo reaches the releases host and watch through the releases module", () => {
    assert.deepEqual(exportsOf("releases.ts", SRC), ["AppActors", "RivetHost", "RivetWatch", "rivetApps"]);
  });
});
