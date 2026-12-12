import { LimitError, MAX_READ_PATHS } from "grove-store";
import type { StoreErrorFields } from "./errors.js";

export const PATH_END = "\0";
export const MAX_PATHS_BODY_BYTES = 32 << 20;
export const pathsTooLarge = () => new LimitError(`the paths come to over ${MAX_PATHS_BODY_BYTES >> 20} MiB, the most one readMany takes`);
export const tooManyPaths = () => new LimitError(`the paths are over ${MAX_READ_PATHS}, the most one readMany takes`);

export type Header =
  | { commit: string }
  | { path: string; mode: string; size: number }
  | { size: number | null }
  | { error: StoreErrorFields }
  | { done: true };
