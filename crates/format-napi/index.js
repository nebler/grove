// Loads the addon that scripts/build-addon.sh builds beside this file. ES modules cannot import a
// .node file, so it is required; a missing one throws here, when this module is first imported.
import { createRequire } from "node:module";

const { hashObject, checkObject, specialFiles, checkSpecial, isDotGit, PackIngest } = createRequire(import.meta.url)("./grove-format.node");

export { hashObject, checkObject, specialFiles, checkSpecial, isDotGit, PackIngest };
