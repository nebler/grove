// Crash tests stop a push at a fixed point and kill the process there (scripts/e2e.sh). The
// hooks exist only when GROVE_TEST_HOOKS=1, which a test instance sets at start; a repo's
// `armPause` action arms its next push.
import type { Hooks, Log } from "grove-store";

export const testHooksOn = process.env.GROVE_TEST_HOOKS === "1";

// Long enough for the test to kill the process; a pause that outlives it lets the push go on.
const TEST_PAUSE_TIMEOUT_MS = 60_000;

/** Hooks that pause the first push after `arm.pauseArmed` is set, after its first object batch. */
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
