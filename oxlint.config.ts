import { defineConfig } from "oxlint";

// anti-slop's generic rules (tools/oxlint/anti-slop, vendored; see its UPSTREAM.md), every one on.
// A rule that fights an honest need is turned off here with its reason, never inline.
export default defineConfig({
  ignorePatterns: [".claude/**", "tools/oxlint/anti-slop/**", "node_modules/**", "data/**"],
  jsPlugins: [{ name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" }],
  rules: {
    "oxc/no-accumulating-spread": "error",
    "anti-slop/no-array-filter-map": "error",
    "anti-slop/no-reduce-accumulator-copy": "error",
    "anti-slop/no-chained-type-assertions": "error",
    "anti-slop/no-conditional-empty-object-spread": "error",
    "anti-slop/no-known-value-widening": "error",
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-object-parameters": "error",
    "anti-slop/no-reflect-apply": "error",
    "anti-slop/no-reflect-get": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/no-unknown-returns": "error",
    "anti-slop/no-unknown-type-aliases": "error",
    "anti-slop/no-unsafe-dictionary-type": "error",
    "anti-slop/no-widen-then-assert": "error",
    "anti-slop/require-readable-spacing": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",
  },
  overrides: [
    {
      // The repros are standalone scripts of 20 to 50 lines, read top to bottom in one screen.
      files: ["repros/**"],
      rules: { "anti-slop/require-readable-spacing": "off" },
    },
    {
      // The parse boundary: action arguments, a fork's input and a copy's refs arrive from the
      // network as whatever JSON a caller sent. Checking them means looking at runtime types.
      files: ["packages/artifacts/src/input.ts"],
      rules: {
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/no-unsafe-dictionary-type": "off",
        "anti-slop/no-known-value-widening": "off",
      },
    },
    {
      // The WebAssembly binding's loader is where a caller's values enter it: it reads the limits
      // as napi's glue does in the addon, stopping at the first field that is not a number.
      files: ["crates/format-wasm/instance.js"],
      rules: { "anti-slop/no-runtime-typeof": "off" },
    },
  ],
});
