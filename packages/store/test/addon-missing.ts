// Loaded with --import in a child process by switch.test.ts: the addon is not built there, as in
// a fresh clone. The addon's loader requires its binary beside it; that require is sent to a
// file that does not exist, so Node itself throws what it throws for a missing addon.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    return next(specifier.endsWith("grove-format.node") ? "./grove-format-not-built.node" : specifier, context);
  },
});
