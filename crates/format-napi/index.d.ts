export type Kind = "blob" | "tree" | "commit" | "tag";

type HexOid40 = string;

type PackedHexOids = Uint8Array;

type PackedAnswers = Uint8Array;

type PackedStoredObjects = Uint8Array;

type PackedSpecialFiles = Uint8Array;

type PackedParentPairs = Uint8Array;

type PackedBasePairs = Uint8Array;

type PackedPlanEntries = Uint8Array;

type BooleanByteFlags = Uint8Array;

type NulTerminatedNames = Uint8Array;

type PackedHead = Uint8Array;

type PackedAdvertisedRefs = Uint8Array;

type Utf8Bytes = Uint8Array;

export const MAX_SIZE: number;

export function hashObject(kind: Kind, contentBytes: Uint8Array): HexOid40;

export function commitParents(commitBytes: Uint8Array): PackedHexOids;

export function tagTarget(compressedTagBytes: Uint8Array, isPrefixOnly: boolean): HexOid40 | null | "more";

export function isDotGit(nameBytes: Uint8Array): boolean;

export interface Bound {
  lines: number;
  bytes: number;
}

export interface Spent {
  lines: number;
  bytes: number;
}

export type Counted = Float64Array;

export interface PushCommand {
  old: HexOid40 | null;
  new: HexOid40 | null;
  name: Uint8Array;
  text: string | null;
}

export function readPush(bound: Bound, bodyBytes: Uint8Array, countedOut?: Counted): { commands: PushCommand[]; capabilities: Uint8Array; end: number; spent: Spent };

export function readFetchV2(bound: Bound, bodyBytes: Uint8Array, countedOut?: Counted):
  | { command: "ls-refs"; peel: boolean; symrefs: boolean; unborn: boolean; spent: Spent }
  | { command: "fetch"; wants: HexOid40[]; haves: HexOid40[]; done: boolean; ofsDelta: boolean; thinPack: boolean; includeTag: boolean; spent: Spent }
  | { command: "end"; spent: Spent };

export function refsWanted(bound: Bound, bodyBytes: Uint8Array, nulTerminatedRefNames: NulTerminatedNames): BooleanByteFlags;

export function readFetchV1(bound: Bound, bodyBytes: Uint8Array, countedOut?: Counted): { wants: HexOid40[]; negotiation: "done" | "pending" | "absent"; ofsDelta: boolean; framing: "raw" | { packet: number }; spent: Spent };

export function validRefName(refNameBytes: Uint8Array, isDeleting: boolean): boolean;

export function advertisement(service: "git-upload-pack" | "git-receive-pack", isProtocolV2: boolean, packedHead: PackedHead, packedRefs: PackedAdvertisedRefs): Uint8Array;

export function pkt(payloadBytes: Uint8Array): Uint8Array;

export function sideband(bandChannel: number, payloadBytes: Uint8Array, maxPacketBytes: number): Uint8Array;

export const FLUSH: Uint8Array;

export const DELIM: Uint8Array;

export interface PackLimits {
  maxPackBytes: number;
  maxObjectBytes: number;
  maxObjects: number;
  maxTotalBytes: number;
  maxBaseBytes: number;
}

export interface Batch {
  objects: Ingested[];
  next: { more: true } | { need: HexOid40 } | { done: number };
}

export interface Ingested {
  id: HexOid40;
  kind: Kind;
  size: number;
  body: Uint8Array;
  whole: boolean;
  delta?: { base: HexOid40; size: number; body: Uint8Array };
  data?: Uint8Array;
}

export class PackIngest {
  constructor(limits: PackLimits, packBytes: Uint8Array);
  step(packBytes: Uint8Array, budgetBytes: number): Batch;
  giveBase(kind: Kind, baseBytes: Uint8Array): void;
  noBase(): void;
  charged(): number;
  peakBaseBytes(): number;
  close(): void;
}

export interface WalkLimits {
  maxBytes: number;
}

export type Scope = "history" | "everything";

export class ReachWalk {
  constructor(limits: WalkLimits, packedTargetOids: PackedHexOids, scope?: Scope);
  tips(packedTipOids: PackedHexOids): boolean;
  step(maxIdCount: number): PackedHexOids | "wait" | "done";
  answer(packedAnswers: PackedAnswers): void;
  reached(packedOids: PackedHexOids): BooleanByteFlags;
  mark(packedStoredObjects: PackedStoredObjects): BooleanByteFlags;
  work(): number;
  close(): void;
}

export type SpecialFile = "gitmodules" | "gitattributes";

export class CheckWalk {
  constructor(limits: WalkLimits);
  root(packedRootOid: PackedHexOids, mustBeKind?: Kind): void;
  step(maxIdCount: number): PackedHexOids | "wait" | "special" | "settled";
  answer(packedAnswers: PackedAnswers): void;
  specials(): PackedSpecialFiles;
  kept(packedBlobOid: PackedHexOids, specialFile: SpecialFile, problemUtf8Bytes?: Utf8Bytes | null): void;
  judge(packedBlobOid: PackedHexOids, specialFile: SpecialFile, blobBytes: Uint8Array): string | null;
  refusal(): string | null;
  checked(): PackedHexOids;
  parentCount(): number;
  parents(startIndex: number, maxRowCount: number): PackedParentPairs;
  reached(packedOids: PackedHexOids): BooleanByteFlags;
  forget(): void;
  work(): number;
  close(): void;
}

export type SelectAsk = "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags" | "wait" | "done";

export class SelectWalk {
  constructor(limits: WalkLimits, packedWantOids: PackedHexOids, packedCommonOids: PackedHexOids, includeTag: boolean);
  step(maxIdCount: number): SelectAsk;
  ids(consumeBatch?: boolean): PackedHexOids;
  answer(packedAnswers: PackedAnswers): void;
  page(packedPageOids: PackedHexOids, isLastPage: boolean): void;
  plan(isThinPack: boolean): PlanWalk;
  work(): number;
  close(): void;
}

export type PlanAsk = "bases" | "wait" | "send" | "done";

export interface PlanWalk {
  step(maxItemCount: number): PlanAsk;
  ids(consumeBatch?: boolean): PackedHexOids;
  entries(consumeBatch?: boolean): PackedPlanEntries;
  answer(packedBasePairs: PackedBasePairs): void;
  objects(): number;
  deltas(): number;
  work(): number;
  close(): void;
}
