// The switch between the TypeScript and the Rust format layer. GROVE_FORMAT, the mode it chooses
// and why are decided in switch/mode.ts, the only module that imports the addon; each call's
// wiring through the switch, and its comparison under `both`, is in a module beside it named for
// what it is about. Everything the store imports of them is exported here, where it always was.
export type { Call, Difference } from "./switch/both.js";

export { Differences, both, differences } from "./switch/both.js";

export type { Mode, InForce } from "./switch/mode.js";

export { modeOf, formatShown, inForce } from "./switch/mode.js";

export { translated, walksOf, checksOf, selectsOf } from "./switch/rust.js";

export { sameProblem, hashObject, fsckObject, specialFiles, specialFileProblem, isDotGit } from "./switch/objects.js";

export type { Sink } from "./switch/ingest.js";

export { coreLimits, rustIngestPack, unmatched, bothIngestPack, ingestPack } from "./switch/ingest.js";

export { REPLAY_BYTES, answerBytes, bothReached, walkWork, reached } from "./switch/walk.js";

export { bothMark, markWork, mark } from "./switch/mark.js";

export { wordedAlone, bothChecks, checkWork, checks } from "./switch/check.js";

export { COMPARED_IDS, bothSelected, selectWork, selected } from "./switch/select.js";

export type { Requests } from "./switch/requests.js";

export { rustRequests, bothRequests, readPush, readFetchV2, readFetchV1, validRefName, advertisement, pkt, sideband, FLUSH, DELIM } from "./switch/requests.js";
