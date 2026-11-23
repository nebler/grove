import type { ObjectType } from "./objects.js";

export const TYPE_NUM = { commit: 1, tree: 2, blob: 3, tag: 4 } as const satisfies Record<ObjectType, number>;
export const OFS_DELTA = 6;
export const REF_DELTA = 7;
export const PACK_HEADER_BYTES = 12;
export const PACK_TRAILER_BYTES = 20;

export interface StoredObject {
  oid: string;
  type: ObjectType;
  size: number;
  z: Buffer;
}

export interface StoredDelta {
  base: string;
  size: number;
  z: Buffer;
}

export type PackEntry = StoredObject | (StoredDelta & { oid: string });
