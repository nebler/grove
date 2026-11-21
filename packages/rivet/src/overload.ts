import { RivetError } from "rivetkit";

const MAX_OVERLOAD_RETRIES = 50;
const OVERLOAD_RETRY_DELAY_MS = 100;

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
