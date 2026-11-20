// The loader's one export, for index.js, for a runtime that is not Node (the package exports it as
// `grove-format-wasm/instance`, beside `./glue` and `./module.wasm`), and for the tests of this
// binding alone: what instance.js says.
import type * as Api from "./index.js";

export interface Bound {
  /** The interface: what index.d.ts declares. */
  api: typeof Api;
  /** Runs `call`, a call of the glue's, as an export of the interface runs one: on a fresh instance if the last one trapped, and its trap made `wasm.trap`. */
  fresh<T>(call: () => T): T;
  /** The length of the current instance's memory, in bytes. */
  memoryBytes(): number;
}

/** The glue wasm-bindgen writes (pkg/grove_format_wasm.js): what of it instance.js calls. */
export interface Glue {
  initSync(options?: { module: Uint8Array | WebAssembly.Module }): { memory: WebAssembly.Memory };
  __wbg_reset_state(): void;
  callerErrorMark(): number;
}

/** The binding over `glue`, instantiated from `module`; a glue already bound returns the binding it has, whatever `module` is. */
export function bind(glue: Glue, module: Uint8Array | WebAssembly.Module): Bound;
