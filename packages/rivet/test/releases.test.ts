// RivetHost's remix over app actors that answer as Rivet's do: what a fork's duplicate_key means
// depends on whether an earlier try of the same call was answered "overloaded".
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LocalWatch, Releases } from "grove-releases";
import { ConflictError } from "grove-store";
import { RivetError } from "rivetkit";
import { type AppActors, RivetHost } from "../src/releases.js";

/** App actors by key; `fork` runs the next of `forks`, each of which may make the child and then answers as Rivet did. */
function actors(forks: ((made: Set<string>, to: string) => void)[]) {
  const made = new Set(["app"]);

  const unused = (): never => {
    throw new Error("remix doesn't call this");
  };

  const handle = (id: string): ReturnType<AppActors["get"]> => ({
    resolve: async () => {
      if (!made.has(id)) throw new RivetError("actor", "not_found", `no actor ${id}`);

      return `actor-${id}`;
    },
    connect: unused,
    resolveRef: unused,
    commit: unused,
    updateRefs: unused,
    read: unused,
    inHistory: unused,
    files: unused,
    log: unused,
    diff: unused,
  });

  const apps: AppActors = {
    get: ([id = ""]: string[]) => handle(id),
    getOrCreate: ([id = ""]: string[]) => handle(id),
    fork: async (_: string, { key: [to = ""] }: { key: string[] }) => {
      forks.shift()?.(made, to);

      return {};
    },
  };

  return new Releases(new RivetHost(apps), new LocalWatch(), { maxRequestBytes: 1, maxResponseBytes: 1 });
}

const overloaded = () => new RivetError("guard", "overloaded", "overloaded");
const duplicate = () => new RivetError("actor", "duplicate_key", "duplicate key");

describe("remix on Rivet", () => {
  it("a remix onto an id someone else created after remix looked: a conflict", async () => {
    const releases = actors([
      (made, to) => {
        made.add(to);
        throw duplicate();
      },
    ]);

    await assert.rejects(releases.remix("app", "fork"), ConflictError);
  });

  it("an overloaded try that made the child, then duplicate_key: the remix succeeded", async () => {
    const releases = actors([
      (made, to) => {
        made.add(to);
        throw overloaded();
      },
      () => {
        throw duplicate();
      },
    ]);

    await releases.remix("app", "fork");
  });
});
