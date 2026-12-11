import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { exportsOf } from "grove-store/testing";

it("the Artifacts package exposes the host's options and operations without its internal input shapes", () => {
  assert.deepEqual(exportsOf("index.ts", join(import.meta.dirname, "../src")), [
    "AbandonOutcome", "ArtifactsError", "ArtifactsErrorCode", "ArtifactsTreeEntry", "CommitMetadata", "CreateOpts", "FileArgs", "FileRead", "ForkOpts", "ForkOutcome", "ForkPolicy", "Forked",
    "Intent", "Kind", "LEASE_MS", "LIMITS", "ListOpts", "ListResult", "LogOpts", "Made", "Namespace", "NamespaceState", "Operation", "RepoHost", "RepoRow", "RepoState", "TokenInfo", "TokenResult",
    "applyForkPolicy", "checkHash", "checkName", "checkScope", "checkText", "checkTtl", "commitInput", "createOpts", "createRepo", "createResult", "deleteRepo", "fail", "fileArgs", "finishDeletes",
    "forkOpts", "forkPolicy", "forkRepo", "listOpts", "listResult", "logOpts", "readBlob", "readCommit", "readFile", "readLog", "readTree", "refMoves", "repoInfo", "toArtifactsError",
  ]);
});
