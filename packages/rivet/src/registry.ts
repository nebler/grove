// grove's actors, for the node (server.ts) and for typed clients (scripts/api.ts).
import { setup } from "rivetkit";
import { namespace } from "./namespace.js";
import { repo } from "./repo.js";

export const registry = setup({ use: { repo, namespace } });
