import type { ActiveRelease as TheirActiveRelease, PublishReleaseInput, ReleaseArtifact } from "@rivet-dev/dynamic-apps-core";
import type { ActiveRelease, Artifact, PublishInput } from "grove-releases";

type Assignable<From, To> = [From] extends [To] ? true : false;

export const checks: [Assignable<Artifact, ReleaseArtifact>, Assignable<ReleaseArtifact, Artifact>, Assignable<PublishReleaseInput, PublishInput>, Assignable<ActiveRelease, TheirActiveRelease>] = [true, true, true, true];
