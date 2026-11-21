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

export async function action<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw userError(e instanceof Error ? e : new Error(String(e)));
  }
}
