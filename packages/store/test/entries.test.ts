import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { exportsOf } from "./source-guards.js";

describe("the package's entries", () => {
  it("the root exports the file store, refs, history, upkeep, errors and the Sql seam, packs in and out (a fetch's pack and options, a push's result), and nothing of git's HTTP", () => {
    assert.deepEqual(exportsOf("index.ts"), [
      "Admission", "BusyError", "Change", "CommitInfo", "CommitInput", "CommitOptions", "CommitTime", "Committed", "ConflictError", "ExportedFile", "FileChange", "FileMode",
      "GcOutcome", "GcResult", "Hooks", "InputError", "Lent", "LentSql", "LimitError", "Limits", "Log", "LogOptions", "MAX_PATH", "Metrics", "NotFoundError", "ObjectType", "PackStream", "PathStat",
      "Person", "ReadOnlyError", "ReceiveResult", "RefChange", "RefMove", "RefResult", "Repository", "RepositoryOptions", "Row", "SealOptions", "SendOptions", "Settings", "Sql", "SqlValue", "TreeEntry",
      "defaultLimits", "fullRef", "minBudget", "silent", "unlimited", "validRefName", "worstCase",
    ]);
  });

  it("grove-store/transport exports what grove-git's smart HTTP takes from the store's insides: the negotiation's and a push body's limits, admission's release, request parsers and writers, the buffer a body is read into, the meters it charges and a refused push's results", () => {
    assert.deepEqual(exportsOf("transport.ts"), [
      "AdvertisedRef", "BodyBytes", "DELIM", "FLUSH", "FetchV2", "Meter", "NEGOTIATION_BYTES", "PUSH_BODY_TIMEOUT_MS", "PUSH_IDLE_TIMEOUT_MS", "Push", "PushCommand",
      "Release", "advertisement", "fetchMeter", "pkt", "pushMeter", "readFetchV1", "readFetchV2", "readPush", "refused", "sideband", "tooLargePush",
    ]);
  });
});
