import { LIMITS } from "grove-artifacts";
import { Admission, type Limits, minBudget } from "grove-store";
import { APP_LIMITS } from "./app.js";

export const DEFAULT_REQUEST_MEMORY_MIB = 3072;

export class ConfigError extends Error {}

export function requestMemoryBytes(env: string | undefined, limits: Limits = LIMITS): number {
  const minimum = Math.max(minBudget(limits), minBudget(APP_LIMITS));

  if (env === undefined || env.trim() === "") return DEFAULT_REQUEST_MEMORY_MIB * 2 ** 20;

  const mib = Number(env);

  if (!Number.isFinite(mib) || mib <= 0) {
    throw new ConfigError(`GROVE_REQUEST_MEMORY_MIB must be a positive number of MiB, got ${JSON.stringify(env)}`);
  }

  const bytes = Math.floor(mib * 2 ** 20);

  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new ConfigError(`GROVE_REQUEST_MEMORY_MIB must be a positive number of MiB within safe integer bytes, got ${JSON.stringify(env)}`);
  }

  if (bytes < minimum) {
    throw new ConfigError(
      `GROVE_REQUEST_MEMORY_MIB must be at least ${Math.ceil(minimum / 2 ** 20)} MiB (clone plus incoming bundle), got ${JSON.stringify(env)}`,
    );
  }

  return bytes;
}

export function createAdmission(env: string | undefined = process.env.GROVE_REQUEST_MEMORY_MIB, limits: Limits = LIMITS): Admission {
  return new Admission(requestMemoryBytes(env, limits));
}
