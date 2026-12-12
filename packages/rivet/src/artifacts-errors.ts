import { ConflictError, ReadOnlyError } from "grove-store";
import { toArtifactsError } from "grove-artifacts";
import { UserError } from "rivetkit";
import { userErrorOf } from "./errors.js";

function artifactsUserError(e: Error): Error {
  if (e instanceof UserError || e instanceof ConflictError || e instanceof ReadOnlyError) return userErrorOf(e);

  const a = toArtifactsError(e);

  if (a.code === "INTERNAL_ERROR") console.error("action failed", e);

  return new UserError(a.message, { code: a.code, metadata: { code: a.numericCode } });
}

export async function action<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw artifactsUserError(e instanceof Error ? e : new Error(String(e)));
  }
}
