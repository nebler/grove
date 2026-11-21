// The binding the suite runs against: the Node addon (crates/format-napi).
import * as addon from "../../crates/format-napi/index.js";

/** The interface the addon exports (crates/format-napi/index.d.ts). */
export type Api = typeof addon;

/** The addon's exports. */
export const api: Api = addon;

/** The code of the addon's own error `fault`, such as `busy`. */
export const code = (fault: string) => `napi.${fault}`;

/** The addon's index.js, for a child Node to import. */
export const index = new URL("../../crates/format-napi/index.js", import.meta.url);
