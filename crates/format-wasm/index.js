// Loads the WebAssembly binding that scripts/build-wasm.sh builds into pkg/, in Node: the module's
// bytes are read from its file and instantiated at once, so the exports are ready when this module
// is first imported, as the addon's are; a missing build throws here. instance.js makes the
// interface, and replaces an instance that trapped. A runtime without node:fs binds the glue
// itself, with what the package exports beside this file (./instance, ./glue, ./module.wasm).
import { readFileSync } from "node:fs";
import * as glue from "./pkg/grove_format_wasm.js";
import { bind } from "./instance.js";

const { api } = bind(glue, readFileSync(new URL("./pkg/grove_format_wasm_bg.wasm", import.meta.url)));

export const {
  MAX_SIZE,
  hashObject,
  checkObject,
  specialFiles,
  checkSpecial,
  isDotGit,
  readPush,
  readFetchV2,
  refsWanted,
  readFetchV1,
  validRefName,
  advertisement,
  pkt,
  sideband,
  FLUSH,
  DELIM,
  PackIngest,
  ReachWalk,
  CheckWalk,
  SelectWalk,
  PlanWalk,
} = api;
