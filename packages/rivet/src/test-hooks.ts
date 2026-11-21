import type { Hooks, Log } from "grove-store";

export const testHooksOn = process.env.GROVE_TEST_HOOKS === "1";

const TEST_PAUSE_TIMEOUT_MS = 60_000;

export function pauseHooks(arm: { pauseArmed: boolean }, log: Log): Hooks {
  if (!testHooksOn) return {};

  return {
    afterObjectBatch: async (n) => {
      if (!arm.pauseArmed) return;

      arm.pauseArmed = false;
      log.warn("PAUSED after a batch", { objects: n });
      await new Promise((r) => setTimeout(r, TEST_PAUSE_TIMEOUT_MS));
    },
  };
}
