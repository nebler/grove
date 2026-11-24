import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CommitInput } from "../src/commit.js";
import { InputError, LimitError } from "../src/errors.js";
import { newRepo, text } from "./repos.js";

class Lying extends Uint8Array {
  override get length() {
    return 1;
  }

  override get byteLength() {
    return 1;
  }
}

const overLimit = (e: Error) => e instanceof LimitError && e.message === "f is over the limit of 32 MiB per file";

describe("a commit's input, taken at the boundary", () => {
  it("bytes are measured by the built-in accessors: 33 MiB whose length is redefined as 1, or whose subclass says 1, are refused as 33 MiB", async () => {
    const repo = await newRepo();
    const redefined = new Uint8Array(33 << 20);

    Object.defineProperty(redefined, "length", { value: 1 });

    for (const f of [redefined, new Lying(33 << 20)]) await assert.rejects(repo.commit({ changes: { f }, message: "lies" }), overLimit);

    assert.equal((await repo.metrics()).objects, 0);
  });

  it("a subclass that misreports its size is stored at its real bytes and size", async () => {
    const repo = await newRepo();
    const bytes = new Lying(5);

    bytes.set(Buffer.from("hello"));
    await repo.commit({ changes: { f: bytes }, message: "subclass" });

    assert.deepEqual([text(await repo.read("main", "f")), (await repo.stat("main", "f"))?.size], ["hello", 5]);
  });

  it("only strings, Uint8Arrays (Buffer among them) and null are contents: a DataView and other typed arrays are refused before anything is read", async () => {
    const repo = await newRepo();
    const others = [new DataView(new ArrayBuffer(4)), new Uint16Array(2), new Int8Array(4), new Float64Array(1), new Uint8ClampedArray(4)];

    for (const f of others) {
      const changes: CommitInput["changes"] = {};

      Object.assign(changes, { f });
      await assert.rejects(repo.commit({ changes, message: "other" }), (e: Error) => e instanceof InputError && e.message === "f: a file's content is a string, a Uint8Array or null");
    }

    await repo.commit({ changes: { f: Buffer.from("buffer") }, message: "buffer" });
    assert.equal(text(await repo.read("main", "f")), "buffer");
  });

  it("every field is a string as it was called: a String object, a message or an author name that is no string is refused", async () => {
    const repo = await newRepo();

    const ill = [{ message: new String("m") }, { message: 1 }, { author: { name: new String("n"), email: "e" } }, { branch: 1 }, { expect: ["a".repeat(40)] }];

    for (const fields of ill) {
      const c: CommitInput = { changes: {}, message: "m" };

      Object.assign(c, fields);
      await assert.rejects(repo.commit(c), InputError);
    }
  });

  it("more than 174,762 paths are refused once the keys are listed, before a single value is read", async () => {
    const repo = await newRepo();
    const changes: Record<string, string | null> = Object.fromEntries(Array.from({ length: 174_762 }, (_, i) => [`p${i}`, null]));
    let read = 0;

    Object.defineProperty(changes, "watched", { enumerable: true, get: () => (read++, "x") });

    await assert.rejects(repo.commit({ changes, message: "too many" }), (e: Error) => e instanceof LimitError && e.message === "a commit changes at most 174762 paths");
    assert.equal(read, 0);
  });
});
