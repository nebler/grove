import type { Limits } from "grove-store";

// Cloudflare Artifacts' limits: all the data of one push, objects in one push, one file, a push's ref updates.
// https://developers.cloudflare.com/artifacts/platform/limits/
export const LIMITS: Limits = { maxPushBytes: 64 << 20, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 };
