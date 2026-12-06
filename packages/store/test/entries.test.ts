import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compiled } from "./source-types.js";

function exportsOf(path: string): string[] {
  const c = compiled();
  const file = c.files.find((f) => f.path === path)?.file;
  const module = file && c.checker.getSymbolAtLocation(file);

  if (!module) throw new Error(`no module ${path}`);

  return c.checker.getExportsOfModule(module).map((s) => s.name).sort();
}

describe("the package's entries", () => {
  it("the root exports the file store, refs, history, upkeep, errors and the Sql seam, and nothing of the git transport", () => {
    assert.deepEqual(exportsOf("index.ts"), [
      "Admission", "BusyError", "Change", "CommitInfo", "CommitInput", "CommitOptions", "CommitTime", "Committed", "ConflictError", "ExportedFile", "FileChange", "FileMode",
      "GcOutcome", "GcResult", "Hooks", "InputError", "Lent", "LentSql", "LimitError", "Limits", "Log", "LogOptions", "MAX_PATH", "Metrics", "NotFoundError", "ObjectType", "PathStat",
      "Person", "ReadOnlyError", "RefChange", "RefMove", "RefResult", "Repository", "RepositoryOptions", "Row", "SealOptions", "Settings", "Sql", "SqlValue", "TreeEntry",
      "fullRef", "minBudget", "silent", "unlimited", "validRefName", "worstCase",
    ]);
  });

  it("grove-store/git exports the git transport: gitHttp, what it is given and returns, and the bound on a negotiation", () => {
    assert.deepEqual(exportsOf("git.ts"), ["Access", "GitHttpResult", "NEGOTIATION_BYTES", "PackStream", "ReceiveResult", "SendOptions", "gitHttp"]);
  });
});
