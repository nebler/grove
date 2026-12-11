import { setup } from "rivetkit";
import { createAdmission } from "./admission.js";
import { appActor } from "./app.js";
import { limitsFrom } from "./limits.js";
import { namespace } from "./namespace.js";
import { repoActor } from "./repo.js";
import { RIVET_MAX_MESSAGE_BYTES } from "./wire-commit.js";
import { workspaceActor } from "./workspace.js";

export { type WorkspaceActors, forkWorkspace, workspaceRemote } from "./workspace.js";

export { type WorkspaceClient, type WorkspaceHandle, workspaceClient } from "./workspace-client.js";

const messages = { maxIncomingMessageSize: RIVET_MAX_MESSAGE_BYTES, maxOutgoingMessageSize: RIVET_MAX_MESSAGE_BYTES };

export function createWorkspaceRegistry(endpoint: string | undefined) {
  const limits = limitsFrom(process.env);
  const admission = createAdmission(process.env.GROVE_REQUEST_MEMORY_MIB, limits);

  return setup({ endpoint, use: { workspace: workspaceActor(admission, limits) }, ...messages });
}

export type WorkspaceRegistry = ReturnType<typeof createWorkspaceRegistry>;

export function createRegistry(
  requestMemoryEnv: string | undefined = process.env.GROVE_REQUEST_MEMORY_MIB,
  endpoint: string | undefined = process.env.RIVET_ENDPOINT || undefined,
  limits = limitsFrom(process.env),
) {
  const admission = createAdmission(requestMemoryEnv, limits);

  return setup({
    endpoint,
    use: { repo: repoActor(admission, limits), namespace, app: appActor(admission), workspace: workspaceActor(admission, limits) },
    ...messages,
  });
}

export type Registry = ReturnType<typeof createRegistry>;
