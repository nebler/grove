// grove's actors, for the node (server.ts) and for typed clients (scripts/api.ts).
import { setup } from "rivetkit";
import { ConfigError, createAdmission } from "./admission.js";
import { appActor } from "./app.js";
import { namespace } from "./namespace.js";
import { repoActor } from "./repo.js";

export { ConfigError };

// An action's arguments and its result each travel as one message, which RivetKit caps at 64 KiB
// in and 1 MiB out by default, and its BARE encoding at 32 MiB whatever these say (bare-ts's
// maxBufferLength, which RivetKit doesn't set). An app's artifact travels as base64 (app.ts).
const RIVET_BARE_MAX_MESSAGE_BYTES = 32 << 20;

export function createRegistry(requestMemoryEnv: string | undefined = process.env.GROVE_REQUEST_MEMORY_MIB) {
  const admission = createAdmission(requestMemoryEnv);

  return setup({
    use: { repo: repoActor(admission), namespace, app: appActor(admission) },
    maxIncomingMessageSize: RIVET_BARE_MAX_MESSAGE_BYTES,
    maxOutgoingMessageSize: RIVET_BARE_MAX_MESSAGE_BYTES,
  });
}

export type Registry = ReturnType<typeof createRegistry>;
