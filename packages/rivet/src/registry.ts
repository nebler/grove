import { setup } from "rivetkit";
import { ConfigError, createAdmission } from "./admission.js";
import { appActor } from "./app.js";
import { limitsFrom, testLimitsLine } from "./limits.js";
import { namespace } from "./namespace.js";
import { repoActor } from "./repo.js";

export { ConfigError, limitsFrom, testLimitsLine };

const RIVET_BARE_MAX_MESSAGE_BYTES = 32 << 20;

export function createRegistry(
  requestMemoryEnv: string | undefined = process.env.GROVE_REQUEST_MEMORY_MIB,
  endpoint: string | undefined = process.env.RIVET_ENDPOINT || undefined,
  limits = limitsFrom(process.env),
) {
  const admission = createAdmission(requestMemoryEnv, limits);

  return setup({
    endpoint,
    use: { repo: repoActor(admission, limits), namespace, app: appActor(admission) },
    maxIncomingMessageSize: RIVET_BARE_MAX_MESSAGE_BYTES,
    maxOutgoingMessageSize: RIVET_BARE_MAX_MESSAGE_BYTES,
  });
}

export type Registry = ReturnType<typeof createRegistry>;
