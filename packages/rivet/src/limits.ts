import { type Limits, defaultLimits } from "grove-store";

export class ConfigError extends Error {}

export const APP_LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 10 << 20, maxRefBytes: 1 << 20 };

const TEST_LIMITS = [
  ["GROVE_TEST_MAX_PUSH_BYTES", "maxPushBytes"],
  ["GROVE_TEST_MAX_OBJECTS", "maxObjects"],
  ["GROVE_TEST_MAX_INFLATED_BYTES", "maxPushInflatedBytes"],
] as const;

export function limitsFrom(env: NodeJS.ProcessEnv): Limits {
  const limits: Limits = { ...defaultLimits };

  for (const [name, key] of TEST_LIMITS) {
    const text = env[name];

    if (text === undefined || text.trim() === "") continue;

    const value = /^\s*[0-9]+\s*$/.test(text) ? Number(text) : Number.NaN;

    if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive whole number, got ${JSON.stringify(text)}`);

    limits[key] = value;
  }

  return limits;
}

export function testLimitsLine(env: NodeJS.ProcessEnv): string | null {
  const set = TEST_LIMITS.flatMap(([name]) => (env[name]?.trim() ? [`${name}=${env[name]?.trim()}`] : []));

  return set.length === 0 ? null : `grove: test limits in effect: ${set.join(" ")}`;
}
