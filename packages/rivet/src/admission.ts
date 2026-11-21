import { Admission } from "grove-store";

export const DEFAULT_REQUEST_MEMORY_MIB = 3072;

export function requestMemoryBytes(env: string | undefined): number {
  if (env === undefined || env.trim() === "") return DEFAULT_REQUEST_MEMORY_MIB * 2 ** 20;

  const mib = Number(env);

  if (!Number.isFinite(mib) || mib <= 0) throw new RangeError(`GROVE_REQUEST_MEMORY_MIB must be a positive number of MiB, got ${JSON.stringify(env)}`);

  return Math.floor(mib * 2 ** 20);
}

export const admission = new Admission(requestMemoryBytes(process.env.GROVE_REQUEST_MEMORY_MIB));
