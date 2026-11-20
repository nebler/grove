// Loaded with --import in a child process by switch.test.ts: the addon is there and cannot be
// loaded, as one built for another machine. Any import of grove-format-napi throws an error that
// is not Node's for a missing module, so a mode that never loads the addon runs as it would
// anyway, and one that does sees the failure.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "grove-format-napi") throw new Error("refused by test/addon-refused.ts");

    return next(specifier, context);
  },
});
