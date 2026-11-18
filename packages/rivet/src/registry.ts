// grove's actors, for the node (server.ts) and for typed clients (scripts/api.ts).
import { setup } from "rivetkit";
import { app } from "./app.js";
import { namespace } from "./namespace.js";
import { repo } from "./repo.js";

// An action's arguments and its result each travel as one message, which RivetKit caps at 64 KiB
// in and 1 MiB out by default, and its BARE encoding at 32 MiB whatever these say (bare-ts's
// maxBufferLength, which RivetKit doesn't set). An app's artifact travels as base64 (app.ts).
const MESSAGE_BYTES = 32 << 20;

export const registry = setup({ use: { repo, namespace, app }, maxIncomingMessageSize: MESSAGE_BYTES, maxOutgoingMessageSize: MESSAGE_BYTES });
