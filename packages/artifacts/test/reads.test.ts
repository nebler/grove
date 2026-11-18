// Cloudflare's reads: the cases e2e can't make happen with real git (a mode git doesn't write, a
// commit fsck would refuse, the edges of log's options). The rest is in scripts/e2e.sh, against git.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LimitError } from "grove-store";
import { checkHash, fileArgs, logOpts } from "../src/input.js";
import { BINARY, TEXT, commitMetadata, contentType, readBlob, treeEntry } from "../src/reads.js";
import { code } from "./fake-host.js";

const commit = (author: string, message = "m\n") => ({ oid: "a".repeat(40), tree: "b".repeat(40), parents: [], author, committer: author, message });

describe("reads", () => {
  it("log's options: HEAD, 50 and 0 by default; a limit over 1000 is cut to 1000; zero, negative, fractional or unknown ones are INVALID_INPUT", () => {
    assert.deepEqual(logOpts(undefined), { ref: "HEAD", limit: 50, offset: 0 });
    assert.deepEqual(logOpts({ ref: "feature/x", limit: 5000, offset: 3 }), { ref: "feature/x", limit: 1000, offset: 3 });

    for (const bad of [{ limit: 0 }, { limit: -1 }, { limit: 1.5 }, { offset: -1 }, { offset: 0.5 }, { ref: "" }, { ref: 7 }, { depth: 1 }, "HEAD"]) {
      assert.throws(() => logOpts(bad), code("INVALID_INPUT"), JSON.stringify(bad));
    }
  });

  it("a hash is 40 lowercase hex digits; readFile needs a non-empty ref and path", () => {
    for (const bad of ["A".repeat(40), "a".repeat(39), "a".repeat(41), 7, null]) assert.throws(() => checkHash(bad), code("INVALID_INPUT"));

    for (const bad of [{ ref: "", path: "a" }, { ref: "main", path: "" }, { ref: "main" }, { ref: "main", path: "a", extra: 1 }, null]) {
      assert.throws(() => fileArgs(bad), code("INVALID_INPUT"), JSON.stringify(bad));
    }
  });

  it("a commit's identities, as git stores them: an empty name, an offset west of UTC; one fsck would refuse is INTERNAL_ERROR", () => {
    assert.deepEqual(commitMetadata(commit(" <e@x> 1700000000 -0700")).author, { name: "", email: "e@x" });
    assert.equal(commitMetadata(commit("A B <e@x> 1700000000 -0700")).authoredAt, 1700000000);
    assert.equal(commitMetadata(commit("a <e> 0 +0000", "")).message, "");
    assert.equal(commitMetadata(commit("a <e> 0 +0000", "no newline")).message, "no newline");
    assert.equal(commitMetadata(commit("a <e> 0 +0000", "two\n\n")).message, "two\n");
    assert.equal(commitMetadata(commit("a <e> 9007199254740993 +0000")).authoredAt, 2 ** 53);
    assert.deepEqual(commitMetadata(commit("A\u00a0\u3000  <e> 0 +0000")).author, { name: "A\u00a0\u3000", email: "e" });
    assert.throws(() => commitMetadata(commit("no email 0 +0000")), code("INTERNAL_ERROR"));
    assert.throws(() => commitMetadata(commit("a <e> soon +0000")), code("INTERNAL_ERROR"));
  });

  it("modes: 100664 reads as git reads it, 100644; one git has no type for is INTERNAL_ERROR", () => {
    assert.deepEqual(treeEntry({ mode: "100664", name: "f", oid: "c".repeat(40) }), { name: "f", mode: "100644", hash: "c".repeat(40), type: "blob" });
    assert.throws(() => treeEntry({ mode: "100600", name: "f", oid: "c".repeat(40) }), code("INTERNAL_ERROR"));
  });

  it("content types: UTF-8 is text/plain, HTML and SVG included; a NUL or bytes that aren't UTF-8 are octet-stream", () => {
    for (const t of ["", "plain\n", "<script>alert(1)</script>", '<svg xmlns="http://www.w3.org/2000/svg"/>', "é ✓"]) assert.equal(contentType(Buffer.from(t)), TEXT, t);

    for (const b of [Buffer.from("a\0b"), Buffer.from([0xff, 0xfe]), Buffer.from([0xc3])]) assert.equal(contentType(b), BINARY);
  });

  it("a read the store refuses for its size is MEMORY_LIMIT (10402)", async () => {
    const tooLarge = { readBlob: () => Promise.reject(new LimitError("the request inflates to over 64 MiB")) };

    await assert.rejects(readBlob({ ...tooLarge, log: never, readCommit: never, readTree: never, read: never }, "a".repeat(40)), { ...code("MEMORY_LIMIT"), numericCode: 10402 });
  });
});

function never(): never {
  throw new Error("not called");
}
