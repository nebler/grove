import { LIMITS } from "grove-artifacts";
import type { Limits } from "grove-store";
import { ConfigError } from "./admission.js";

const TEST_LIMITS = [
  ["GROVE_TEST_MAX_PUSH_BYTES", "maxPushBytes"],
  ["GROVE_TEST_MAX_OBJECTS", "maxObjects"],
  ["GROVE_TEST_MAX_INFLATED_BYTES", "maxPushInflatedBytes"],
] as const;

export function limitsFrom(env: NodeJS.ProcessEnv): Limits {
  const limits: Limits = { ...LIMITS };

  for (const [name, key] of TEST_LIMITS) {
    const text = env[name];

    if (text === undefined || text.trim() === "") continue;

    const value = Number(text);

    if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive whole number, got ${JSON.stringify(text)}`);

    limits[key] = value;
  }

  return limits;
}

export function testLimitsLine(limits: Limits): string | null {
  const set = TEST_LIMITS.filter(([, key]) => limits[key] !== LIMITS[key]);

  return set.length === 0 ? null : `grove: test limits in effect: ${set.map(([name, key]) => `${name}=${limits[key]}`).join(" ")}`;
}
