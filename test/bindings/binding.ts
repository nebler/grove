// The bindings the shared suite runs against: the Node addon (crates/format-napi) and the
// WebAssembly binding (crates/format-wasm), each if it is built, or only the one GROVE_BINDING
// names (`napi` or `wasm`), which must then be built. Every file of the suite runs its tests once
// for each binding here; interface.test.ts says which binding it skipped and why.
import { existsSync } from "node:fs";

/** The interface both bindings export: one index.d.ts, which both packages hold. */
export type Api = typeof import("../../crates/format-napi/index.js");

export interface Binding {
  /** The binding's name, which is also the first part of the code of each error of its own: `napi.bad_number`, `wasm.bad_number`. */
  name: "napi" | "wasm";
  api: Api;
  /** The code of the binding's own error `fault`, such as `busy`. */
  code: (fault: string) => string;
  /** The binding's index.js, for a child Node to import. */
  index: URL;
}

const known = [
  { name: "napi", dir: "../../crates/format-napi/", file: "grove-format.node", build: "scripts/build-addon.sh" },
  { name: "wasm", dir: "../../crates/format-wasm/", file: "pkg/grove_format_wasm_bg.wasm", build: "scripts/build-wasm.sh" },
] as const;

const chosen = process.env.GROVE_BINDING || undefined;

if (chosen !== undefined && !known.some((k) => k.name === chosen)) throw new Error(`GROVE_BINDING=${chosen}: it is napi or wasm`);

/** The bindings to test. */
export const bindings: Binding[] = [];

/** Why a binding is not tested, one line each. */
export const skipped: string[] = [];

for (const { name, dir, file, build } of known) {
  if (chosen !== undefined && chosen !== name) {
    skipped.push(`the ${name} binding: GROVE_BINDING=${chosen}`);
    continue;
  }

  if (!existsSync(new URL(dir + file, import.meta.url))) {
    if (chosen === name) throw new Error(`GROVE_BINDING=${name}, but it is not built: run ${build}`);

    skipped.push(`the ${name} binding is not built: run ${build}`);
    continue;
  }

  const api: Api = name === "napi" ? await import("../../crates/format-napi/index.js") : await import("../../crates/format-wasm/index.js");

  bindings.push({ name, api, code: (fault) => `${name}.${fault}`, index: new URL(`${dir}index.js`, import.meta.url) });
}
