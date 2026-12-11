import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { accessors, compiled, exportsOf, rawHandles, unkept } from "grove-store/testing";

const SRC = join(import.meta.dirname, "../src");

const ALLOWED = {
  "git-http.ts#NEEDS_MORE": "two error codes, a constant",
  "http-body.ts#cancel": "one AbortController, whose signal's reason the standard library types as any: it holds the one reason it is aborted with",
} satisfies Record<string, string>;

describe("grove-git's source, read by the store's guards", () => {
  it("no class field or module-level value of grove-git's source reaches a type that grows (a Map, a Set, a WeakMap, a WeakSet, an array or a tuple, or any) but inside the store's KeptMap and KeptList, or is allowed with its reason", () => {
    const growing = unkept(compiled([], SRC));

    assert.deepEqual({ unallowed: growing.filter((k) => !(k in ALLOWED)), allowed: Object.keys(ALLOWED).filter((k) => growing.includes(k)).sort() }, {
      unallowed: [],
      allowed: Object.keys(ALLOWED).sort(),
    });
  });

  it("no record in grove-git's source has an accessor: a getter or setter in an object literal, or Object.defineProperty", () => {
    assert.deepEqual(accessors(compiled([], SRC)), []);
  });

  it("no module of grove-git has a value of the host's Sql type, names execute or imports node:sqlite", () => {
    assert.deepEqual(rawHandles(compiled([], SRC)), []);
  });

  it("grove-git exports the git transport: gitHttp, what it is given and returns, protocol 2's capability advertisement, and its reading of a request's body within a size and a deadline, which the workspace's /read-many shares", () => {
    assert.deepEqual(exportsOf("index.ts", SRC), ["Access", "GitHttpResult", "gitHttp", "readBody", "uploadPackV2Advertisement"]);
  });
});
