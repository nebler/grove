// What only the WebAssembly binding does with a size, where a `usize` is 32 bits: bytes of 4 GiB
// or more have no room in a module's memory, which is at most 4 GiB in all, so they are refused as
// out of memory, blamed on the host, before anything of them is copied or read, and never read as
// a shorter length (a u32 read of 2^32 is 0), unless the core refuses them first by their length,
// as it refuses a pack of 4 GiB over its limit in both bindings (test/bindings/pack-ingest.test.ts).
// The sizes the binding takes, up to MAX_SIZE, are in the shared suite too. Skipped, saying so, until
// scripts/build-wasm.sh has built the binding.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

const built = existsSync(new URL("../pkg/grove_format_wasm_bg.wasm", import.meta.url));
const wasm = built ? await import("../index.js") : undefined;
const skip = built ? false : "the WebAssembly binding is not built: run scripts/build-wasm.sh";

/** The code and message of what `call` throws. */
function thrown(call: () => void): { code: unknown; blame: unknown; message: string } | "nothing thrown" {
  try {
    call();

    return "nothing thrown";
  } catch (e) {
    if (!(e instanceof Error)) throw e;

    return { code: "code" in e ? e.code : undefined, blame: "blame" in e ? e.blame : undefined, message: e.message };
  }
}

// Zeroed pages are not touched until they are written, so the two arrays cost no real memory. A
// .gitattributes and a base are first checked by their length alone, which the core answers as
// the addon's does; so is a pack, in the shared suite.
test("bytes of 4 GiB or more are refused as out of memory, blamed on the host, at every export that takes bytes and cannot refuse them by their length, not read as fewer", { skip }, () => {
  if (!wasm) return;

  const { PackIngest } = wasm;
  // Every limit at one byte: a base is refused by its length (not asked for) before its copy.
  const limits = { maxPackBytes: 1, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
  const refused = (size: number) => ({ code: "wasm.out_of_memory", blame: "host", message: `no room in the WebAssembly instance for a copy of ${size} bytes` });

  for (const size of [2 ** 32, 2 ** 32 + 4]) {
    const bytes = new Uint8Array(size);

    assert.deepEqual(
      [
        thrown(() => wasm.hashObject("blob", bytes)),
        thrown(() => wasm.checkObject("blob", bytes)),
        thrown(() => wasm.specialFiles(bytes)),
        thrown(() => wasm.isDotGit(bytes)),
        thrown(() => wasm.checkSpecial("gitattributes", bytes)),
        thrown(() => new PackIngest(limits, Buffer.alloc(0)).giveBase("blob", bytes)),
      ],
      [
        ...Array.from({ length: 4 }, () => refused(size)),
        { code: "fsck.gitattributes_too_large", blame: "input", message: ".gitattributes too large to parse" },
        { code: "pack.unasked_base", blame: "host", message: "a base was given when none was asked for" },
      ],
      String(size),
    );
  }
});

// No allocation on wasm32 may be larger than isize::MAX, 2^31 - 1 bytes, so a copy of 2 GiB is
// refused before the instance grows: fallibly, an error and not a trap.
test("bytes of 2 GiB are refused as out of memory, blamed on the host: an export's copy by the binding, a pack's by the core on the first step", { skip }, () => {
  if (!wasm) return;

  const bytes = new Uint8Array(2 ** 31);
  const limits = { maxPackBytes: wasm.MAX_SIZE, maxObjectBytes: 1, maxObjects: 1, maxTotalBytes: 1, maxBaseBytes: 1 };
  const reader = new wasm.PackIngest(limits, bytes);

  assert.deepEqual(
    [thrown(() => wasm.hashObject("blob", bytes)), thrown(() => reader.step(1)), wasm.hashObject("blob", Buffer.from("x"))],
    [
      { code: "wasm.out_of_memory", blame: "host", message: "no room in the WebAssembly instance for a copy of 2147483648 bytes" },
      { code: "pack.out_of_memory", blame: "host", message: "no memory for 2147483648 bytes" },
      "c1b0730e0133447badcfd47fd144e254807b06e1",
    ],
  );
});
