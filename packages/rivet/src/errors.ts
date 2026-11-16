// The store's and Artifacts' errors as RivetKit's UserError, which reaches the caller with its
// code; Cloudflare's numeric code rides in `metadata.code`.
import { ConflictError, ReadOnlyError } from "grove-store";
import { toArtifactsError } from "grove-artifacts";
import { UserError } from "rivetkit";

function userError(e: Error): UserError {
  if (e instanceof UserError) return e;

  if (e instanceof ConflictError) return new UserError(e.message, { code: "conflict", metadata: { current: e.current } });

  if (e instanceof ReadOnlyError) return new UserError(e.message, { code: "read_only" });

  const a = toArtifactsError(e);

  if (a.code === "INTERNAL_ERROR") console.error("action failed", e);

  return new UserError(a.message, { code: a.code, metadata: { code: a.numericCode } });
}

/** Runs an action, its errors as UserErrors. */
export async function action<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw userError(e instanceof Error ? e : new Error(String(e)));
  }
}
