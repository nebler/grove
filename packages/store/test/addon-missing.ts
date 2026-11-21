import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    return next(specifier.endsWith("grove-format.node") ? "./grove-format-not-built.node" : specifier, context);
  },
});
