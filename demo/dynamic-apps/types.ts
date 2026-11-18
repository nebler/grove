// grove-releases declares Dynamic Apps' shapes itself, so it needn't depend on the package. tsc
// checks them here against @rivet-dev/dynamic-apps-core's own (npm run typecheck); server.ts
// checks the three hooks the same way.
import type { ActiveRelease as TheirActiveRelease, PublishReleaseInput, ReleaseArtifact } from "@rivet-dev/dynamic-apps-core";
import type { ActiveRelease, Artifact, PublishInput } from "../../packages/releases/src/index.js";

type Assignable<From, To> = [From] extends [To] ? true : false;

// The artifact both ways; what a hook takes from theirs; what a hook returns into theirs.
export const checks: [Assignable<Artifact, ReleaseArtifact>, Assignable<ReleaseArtifact, Artifact>, Assignable<PublishReleaseInput, PublishInput>, Assignable<ActiveRelease, TheirActiveRelease>] = [true, true, true, true];
