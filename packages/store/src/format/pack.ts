// Packfiles: the shapes of what goes in and out of them, and git's numbers for entry kinds.
// Reading a pushed pack is in pack-read.ts, streaming the packs we send in pack-write.ts.
import type { ObjectType } from "./objects.js";

export const TYPE_NUM = { commit: 1, tree: 2, blob: 3, tag: 4 } as const satisfies Record<ObjectType, number>;
export const NUM_TYPE = new Map<number, ObjectType>([[1, "commit"], [2, "tree"], [3, "blob"], [4, "tag"]]);
export const OFS_DELTA = 6;
export const REF_DELTA = 7;

/** An object as stored: its zlib-compressed content, which is also its packfile body. */
export interface StoredObject {
  oid: string;
  type: ObjectType;
  size: number;
  z: Buffer;
}

/**
 * A delta an object arrived as in a pushed pack: its base, the delta's own size and its
 * compressed bytes (the pack entry's body). Kept so packs we send can reuse it, as git does.
 */
export interface StoredDelta {
  base: string;
  size: number;
  z: Buffer;
}

/** One entry of a pack we send: a whole object, or a delta against `base`. */
export type PackEntry = StoredObject | (StoredDelta & { oid: string });
