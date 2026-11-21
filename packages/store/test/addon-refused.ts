import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "grove-format-napi") throw new Error("refused by test/addon-refused.ts");

    return next(specifier, context);
  },
});
