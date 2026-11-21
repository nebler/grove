// The Node addon against real git: the ids it gives are git's, and an error crosses with the
// addon's code, whose fault it is, whether it is a limit, and the message.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { api as binding, code } from "./binding.js";

/** The id git gives an object of type `kind` with content `data`. */
function gitHash(kind: string, data: Uint8Array): string {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

  return execFileSync("git", ["hash-object", "-t", kind, "--stdin"], { input: data, env, maxBuffer: 1 << 20 }).toString().trim();
}

const blob = Buffer.from("hello\n");
const blobId = "ce013625030ba8dba906f756967f9e9ca394464a";
const tree = Buffer.concat([Buffer.from("100644 hello\0"), Buffer.from(blobId, "hex")]);
const person = "t <t@t> 1700000000 +0000";
const commit = Buffer.from(`tree ${gitHash("tree", tree)}\nauthor ${person}\ncommitter ${person}\n\nm\n`);
const tag = Buffer.from(`object ${gitHash("commit", commit)}\ntype commit\ntag v1\ntagger ${person}\n\nt\n`);

describe("napi: hashObject", () => {
  test("gives git's id for a blob, a tree, a commit and a tag", () => {
    const objects = [["blob", blob], ["tree", tree], ["commit", commit], ["tag", tag]] as const;

    for (const [kind, data] of objects) assert.equal(binding.hashObject(kind, data), gitHash(kind, data), kind);
  });

  test("gives git's id for an empty blob", () => {
    assert.equal(binding.hashObject("blob", new Uint8Array()), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });

  test("gives git's id for a blob of 64 MiB", () => {
    const big = Buffer.alloc(64 << 20);

    for (let i = 0; i < big.length; i += 4096) big[i] = i >>> 12;

    assert.equal(binding.hashObject("blob", big), gitHash("blob", big));
  });

  test("throws an Error of the host's for an unknown kind, which the store passes, not the pusher: the binding's code, not a limit", () => {
    const kind: string = "tre";
    let thrown: unknown;

    try {
      // SAFETY: the type says what JavaScript may pass; this test passes what it may not.
      binding.hashObject(kind as "blob", blob);
    } catch (e) {
      thrown = e;
    }

    assert.ok(thrown instanceof Error);
    assert.deepEqual(
      { ...thrown, message: thrown.message },
      { message: "an object's type is blob, tree, commit or tag", code: code("bad_kind"), blame: "host", isLimit: false },
    );
  });
});

describe("napi: tagTarget", () => {
  const z = deflateSync(tag);
  const target = gitHash("commit", commit);

  test("reads a stored tag's target from its zlib stream, or from its start, and asks for more where the start is short", () => {
    const answers = Array.from({ length: z.length + 1 }, (_, cut) => binding.tagTarget(z.subarray(0, cut), true));
    const first = answers.indexOf(target);

    assert.deepEqual([binding.tagTarget(z, false), first > 0], [target, true]);
    assert.deepEqual(new Set(answers.slice(0, first)), new Set(["more"]));
    assert.deepEqual(new Set(answers.slice(first)), new Set([target]));
  });

  test("names no target for a stream whose first two lines are no object and type, and throws the core's zlib error for bytes that are no stream", () => {
    assert.equal(binding.tagTarget(deflateSync(commit), false), null);
    assert.throws(() => binding.tagTarget(Buffer.from("not zlib at all"), true), { code: "zlib.corrupt", blame: "input", isLimit: false });
  });
});
