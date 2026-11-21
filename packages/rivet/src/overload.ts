// Rivet's storage answers "overloaded" while a volume is in transition, as a source's is for a
// moment after it was forked. Used by both hosts of a fork: namespace.ts and releases.ts.
import { RivetError } from "rivetkit";

const MAX_OVERLOAD_RETRIES = 50;
const OVERLOAD_RETRY_DELAY_MS = 100;

/** Runs `step` again while Rivet answers "overloaded" (it asks for 100 ms), at most 50 times. Only for steps safe to repeat. */
export async function retryingOverload<T>(step: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await step();
    } catch (e) {
      if (!(RivetError.isRivetError(e) && e.code === "overloaded") || tries === MAX_OVERLOAD_RETRIES) throw e;

      await new Promise((r) => setTimeout(r, OVERLOAD_RETRY_DELAY_MS));
    }
  }
}
