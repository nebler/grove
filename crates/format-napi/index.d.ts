export type Kind = "blob" | "tree" | "commit" | "tag";

type HexOid = string;

type CompressedObjectBytes = Uint8Array;

type CompressedDeltaBytes = Uint8Array;

type InflatedObjectBytes = Uint8Array;

type PackedHexOids = Uint8Array;

type PackedAnswers = Uint8Array;

type PackedStoredObjects = Uint8Array;

type PackedSpecialFiles = Uint8Array;

type PackedParentPairs = Uint8Array;

type PackedBasePairs = Uint8Array;

type PackedPlanEntries = Uint8Array;

type BooleanByteFlags = Uint8Array;

export const MAX_SIZE: number;

export function hashObject(kind: Kind, contentBytes: Uint8Array): HexOid;

export function commitParents(commitBytes: Uint8Array): PackedHexOids;

export function tagTarget(compressedTagBytes: CompressedObjectBytes, isPrefixOnly: boolean): HexOid | null | "more";

export function isDotGit(nameBytes: Uint8Array): boolean;

export function applyDelta(baseBytes: InflatedObjectBytes, deltaBytes: Uint8Array, maxBytes: number): InflatedObjectBytes;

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
  old: HexOid | null;
  new: HexOid | null;
  name: Uint8Array;
  text: string | null;
}

export function readPush(bound: Bound, bodyBytes: Uint8Array, countedOut?: Counted): { commands: PushCommand[]; capabilities: Uint8Array; end: number; spent: Spent };

export function readFetchV2(bound: Bound, bodyBytes: Uint8Array, countedOut?: Counted):
  | { command: "ls-refs"; peel: boolean; symrefs: boolean; unborn: boolean; spent: Spent }
  | { command: "fetch"; wants: HexOid[]; haves: HexOid[]; done: boolean; ofsDelta: boolean; thinPack: boolean; includeTag: boolean; spent: Spent }
  | { command: "end"; spent: Spent };

export function refsWanted(bound: Bound, bodyBytes: Uint8Array, nulTerminatedRefNames: Uint8Array): BooleanByteFlags;

export function readFetchV1(bound: Bound, bodyBytes: Uint8Array, countedOut?: Counted): { wants: HexOid[]; negotiation: "done" | "pending" | "absent"; ofsDelta: boolean; framing: "raw" | { packet: number }; spent: Spent };

export function validRefName(refNameBytes: Uint8Array, isDeleting: boolean): boolean;

export function advertisement(service: "git-upload-pack" | "git-receive-pack", isProtocolV2: boolean, packedHead: Uint8Array, packedRefs: Uint8Array): Uint8Array;

export function pkt(payloadBytes: Uint8Array): Uint8Array;

export function sideband(band: number, payloadBytes: Uint8Array, packet: number): Uint8Array;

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
  used: number;
  next: { more: true } | { read: number; len: number } | { need: HexOid } | { done: number };
}

export interface StreamCounts {
  peakBaseBytes: number;
  rereads: number;
  rereadBytes: number;
}

export type Ingested = {
  id: HexOid;
  kind: Kind;
  size: number;
  at: number;
  len: number;
  data?: InflatedObjectBytes;
} & ({} | { baseAt: number } | { baseId: HexOid });

export class PackStream {
  constructor(limits: PackLimits);
  feed(packBytes: Uint8Array, budget: number): Batch;
  finish(budget: number): Batch;
  read(storedPackBytes: Uint8Array): void;
  giveBase(kind: Kind, baseBytes: Uint8Array): void;
  noBase(): void;
  nextBases(most: number): PackedHexOids;
  charged(): number;
  counts(): StreamCounts;
  close(): void;
}

export interface WalkLimits {
  maxBytes: number;
}

export type Scope = "history" | "everything";

export class ReachWalk {
  constructor(limits: WalkLimits, packedTargetOids: PackedHexOids, scope?: Scope);
  tips(packedTipOids: PackedHexOids): boolean;
  step(maxIds: number): PackedHexOids | "wait" | "done";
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
  step(maxIds: number): PackedHexOids | "wait" | "special" | "settled";
  answer(packedAnswers: PackedAnswers): void;
  offer(packedBodyAnswers: PackedAnswers): void;
  specials(): PackedSpecialFiles;
  kept(packedBlobOid: PackedHexOids, specialFile: SpecialFile, problemUtf8Bytes?: Uint8Array | null): void;
  judge(packedBlobOid: PackedHexOids, specialFile: SpecialFile, blobBytes: Uint8Array): string | null;
  refusal(): string | null;
  checked(): PackedHexOids;
  parentCount(): number;
  parents(start: number, limit: number): PackedParentPairs;
  reached(packedOids: PackedHexOids): BooleanByteFlags;
  forget(): void;
  work(): number;
  close(): void;
}

export type SelectAsk = "look" | "expand" | "commits" | "trees" | "tagRefs" | "tags" | "wait" | "done";

export class SelectWalk {
  constructor(limits: WalkLimits, packedWantOids: PackedHexOids, packedCommonOids: PackedHexOids, includeTag: boolean);
  step(maxIds: number): SelectAsk;
  ids(consumeBatch?: boolean): PackedHexOids;
  answer(packedAnswers: PackedAnswers): void;
  page(packedPageOids: PackedHexOids, isLastPage: boolean): void;
  plan(isThinPack: boolean): PlanWalk;
  work(): number;
  close(): void;
}

export type PlanAsk = "bases" | "wait" | "send" | "done";

export interface PlanWalk {
  step(maxIds: number): PlanAsk;
  ids(consumeBatch?: boolean): PackedHexOids;
  entries(consumeBatch?: boolean): PackedPlanEntries;
  answer(packedBasePairs: PackedBasePairs): void;
  objects(): number;
  deltas(): number;
  work(): number;
  close(): void;
}

export {};
