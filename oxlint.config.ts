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
    // grove-store/transport is grove-git's way into the store's insides; a host imports grove-store and grove-git.
    "no-restricted-imports": ["error", {
      paths: [{ name: "grove-store/transport", message: "Only grove-git imports grove-store/transport; a host imports grove-store and grove-git." }],
    }],
  },
  overrides: [
    {
      // The host's Sql reaches the store through gateOf alone: no module of the store but the gate
      // and the public entry that re-exports it for hosts can name its type, and none imports a
      // test helper that holds one.
      files: ["packages/store/src/**"],
      rules: {
        "no-restricted-imports": ["error", {
          paths: [
            { name: "./sql.js", importNames: ["Sql"], message: "Only sql.ts holds the host's Sql; take a Gate or a Db." },
            { name: "../sql.js", importNames: ["Sql"], message: "Only sql.ts holds the host's Sql; take a Gate or a Db." },
            { name: "node:sqlite", message: "The store reaches SQLite only through its host's Sql, inside sql.ts." },
            { name: "./index.js", message: "The public entry is for hosts; a module of the store imports what it needs from where it is defined." },
            { name: "../index.js", message: "The public entry is for hosts; a module of the store imports what it needs from where it is defined." },
          ],
          patterns: [{ group: ["**/test/**", "../test/*", "../../test/*"], message: "The store's source does not import its tests' helpers." }],
        }],
      },
    },
    {
      // The gate measures the values a statement writes and the rows a host returns against the
      // widths each statement declares, and kept.ts checks the shape of each value it keeps: both
      // mean looking at whether a value is text, bytes, a record or something else.
      files: ["packages/store/src/sql.ts", "packages/store/src/statements.ts", "packages/store/src/kept.ts"],
      rules: { "anti-slop/no-runtime-typeof": "off" },
    },
    {
      // The public entry re-exports Sql for hosts, and the gate is where it is held.
      files: ["packages/store/src/index.ts", "packages/store/src/sql.ts"],
      rules: { "no-restricted-imports": "off" },
    },
    {
      files: ["packages/releases/src/**"],
      rules: {
        "no-restricted-imports": ["error", {
          patterns: [{ group: ["grove-store/*"], message: "grove-releases uses the file store alone: import it from grove-store." }],
        }],
      },
    },
    {
      // The repros are standalone scripts of 20 to 50 lines, read top to bottom in one screen.
      files: ["repros/**"],
      rules: { "anti-slop/require-readable-spacing": "off" },
    },
    {
      // The file API's parse boundary: a commit's input is whatever object the host passed. Taking
      // it once means looking at the runtime type of each value.
      files: ["packages/store/src/staged.ts"],
      rules: {
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/no-unknown-returns": "off",
        "anti-slop/no-object-parameters": "off",
        "anti-slop/no-reflect-get": "off",
        "anti-slop/no-unsafe-dictionary-type": "off",
      },
    },
    {
      // The parse boundary of a commit sent to the app or workspace actor: whatever JSON a caller
      // sent. Checking its changes, bytes and modes means looking at runtime types.
      files: ["packages/rivet/src/wire-commit.ts"],
      rules: {
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/no-unsafe-dictionary-type": "off",
      },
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
      files: ["packages/git/**"],
      rules: { "no-restricted-imports": "off" },
    },
    {
      // grove-git serves git over the store's Repository: its source holds no host Sql, reaches no SQLite
      // and no addon, and imports no test helper, as the store's own source does not.
      files: ["packages/git/src/**"],
      rules: {
        "no-restricted-imports": ["error", {
          paths: [
            { name: "grove-store", importNames: ["Sql"], message: "Only the store's sql.ts holds the host's Sql; grove-git takes a Repository." },
            { name: "node:sqlite", message: "grove-git reaches SQLite only through the store." },
            { name: "grove-format-napi", message: "grove-git reaches the addon only through the store's wrappers, in grove-store/transport." },
            { name: "grove-store/testing", message: "grove-git's source does not import the store's test helpers." },
          ],
          patterns: [{ group: ["**/test/**", "../test/*"], message: "grove-git's source does not import its tests' helpers." }],
        }],
      },
    },
  ],
});
