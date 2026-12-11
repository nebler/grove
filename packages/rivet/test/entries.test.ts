import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as releases from "grove-rivet/releases";
import * as testing from "grove-rivet/testing";
import { exportsOf } from "grove-store/testing";

const SRC = join(import.meta.dirname, "../src");

describe("grove-rivet's entries", () => {
  it("the root exports the registry and its type, a workspace's client, its handle and its remote, and the fork of a workspace with the actors it takes", () => {
    assert.deepEqual(exportsOf("registry.ts", SRC), ["Registry", "WorkspaceActors", "WorkspaceClient", "WorkspaceHandle", "WorkspaceRegistry", "createRegistry", "createWorkspaceRegistry", "forkWorkspace", "workspaceClient", "workspaceRemote"]);
  });

  it("grove-rivet/start exports both starts, what they return, the engine it starts and the caps it gives it, the error a bad configuration throws and the line that names test limits in effect", () => {
    assert.deepEqual(exportsOf("start.ts", SRC), ["ConfigError", "Engine", "Grove", "engineCaps", "startGrove", "startWorkspaces", "testLimitsLine"]);
  });

  it("the demos can import the releases host and the actor helpers from the declared package entries", () => {
    assert.deepEqual(Object.keys(releases).sort(), ["RivetHost", "RivetWatch", "rivetApps"]);
    assert.deepEqual(Object.keys(testing).sort(), ["destroyActor", "workspacesOfRun"]);
    assert.deepEqual(exportsOf("releases.ts", SRC), ["AppActors", "RivetHost", "RivetWatch", "rivetApps"]);
  });
});
