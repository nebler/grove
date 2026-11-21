import * as addon from "../../crates/format-napi/index.js";

export type Api = typeof addon;

export const api: Api = addon;

export const code = (fault: string) => `napi.${fault}`;

export const index = new URL("../../crates/format-napi/index.js", import.meta.url);
