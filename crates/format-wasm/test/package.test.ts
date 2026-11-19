// What the package exports for a runtime that is not Node (a bundler's output, an edge runtime):
// `.` is index.js, which reads the module's file with node:fs; `./instance`, `./glue` and
// `./module.wasm` are the loader's binder, wasm-bindgen's glue and the module itself, which such a
// runtime binds over the module it compiled. Neither script imports anything. Skipped, saying so,
// until scripts/build-wasm.sh has built the binding.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { Bound, Glue } from "../instance.js";

const built = existsSync(new URL("../pkg/grove_format_wasm_bg.wasm", import.meta.url));
const skip = built ? false : "the WebAssembly binding is not built: run scripts/build-wasm.sh";

test("the binder, the glue and the module are exported, import nothing, and bound over a compiled module hash as git does", { skip }, async () => {
  if (!built) return;

  // Resolved by the package's own name, through its exports.
  const resolved = (path: string) => new URL(import.meta.resolve(`grove-format-wasm/${path}`));
  const [instance, glue, wasm] = [resolved("instance"), resolved("glue"), resolved("module.wasm")];
  const imports = (url: URL) => readFileSync(url, "utf8").match(/^\s*import\s|\bimport\(|\brequire\(/gm) ?? [];
  const binder: { bind(glue: Glue, module: WebAssembly.Module): Bound } = await import(instance.href);
  const { api } = binder.bind(await import(`${glue.href}?${Math.random()}`), new WebAssembly.Module(readFileSync(wasm)));

  assert.deepEqual(
    [[instance, glue, wasm].map((url) => url.href.slice(new URL("..", import.meta.url).href.length)), imports(instance), imports(glue), api.hashObject("blob", Buffer.from("x"))],
    [["instance.js", "pkg/grove_format_wasm.js", "pkg/grove_format_wasm_bg.wasm"], [], [], "c1b0730e0133447badcfd47fd144e254807b06e1"],
  );
});
