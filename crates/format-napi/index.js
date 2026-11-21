import { createRequire } from "node:module";
import { types } from "node:util";

const addon = createRequire(import.meta.url)("./grove-format.node");

const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const intrinsicGetterOf = (prototype, key) => Function.prototype.call.bind(Object.getOwnPropertyDescriptor(prototype, key).get);
const typedArrayBufferOf = intrinsicGetterOf(TypedArrayPrototype, "buffer");
const typedArrayLengthOf = intrinsicGetterOf(TypedArrayPrototype, "length");
const typedArrayTagOf = intrinsicGetterOf(TypedArrayPrototype, Symbol.toStringTag);
const isArrayBufferDetached = intrinsicGetterOf(ArrayBuffer.prototype, "detached");

const assertTypedArrayInBounds = Function.prototype.call.bind(TypedArrayPrototype.keys);

function isResizedOutOfBoundsUint8Array(bytes) {
  if (typedArrayTagOf(bytes) !== "Uint8Array" || typedArrayLengthOf(bytes) !== 0 || isArrayBufferDetached(typedArrayBufferOf(bytes))) return false;

  try {
    assertTypedArrayInBounds(bytes);
  } catch {
    return true;
  }

  return false;
}

function requireUnsharedInBoundsBytes(bytes) {
  if (!types.isTypedArray(bytes)) return bytes;

  if (types.isSharedArrayBuffer(typedArrayBufferOf(bytes))) {
    throw Object.assign(new Error("bytes over a SharedArrayBuffer, which another thread may write, are not read"), {
      code: "napi.shared_buffer",
      blame: "host",
      isLimit: false,
    });
  }

  if (isResizedOutOfBoundsUint8Array(bytes)) throw Object.assign(new Error("a Uint8Array that ends past its buffer"), { code: "InvalidArg" });

  return bytes;
}

export const MAX_SIZE = addon.MAX_SIZE;
export const hashObject = (kind, data) => addon.hashObject(kind, requireUnsharedInBoundsBytes(data));
export const commitParents = (data) => addon.commitParents(requireUnsharedInBoundsBytes(data));
export const isDotGit = (name) => addon.isDotGit(requireUnsharedInBoundsBytes(name));
export const tagTarget = (z, cut) => addon.tagTarget(requireUnsharedInBoundsBytes(z), cut);
export const readPush = (bound, body, counted) => addon.readPush(bound, requireUnsharedInBoundsBytes(body), requireUnsharedInBoundsBytes(counted));
export const readFetchV2 = (bound, body, counted) => addon.readFetchV2(bound, requireUnsharedInBoundsBytes(body), requireUnsharedInBoundsBytes(counted));
export const refsWanted = (bound, body, names) => addon.refsWanted(bound, requireUnsharedInBoundsBytes(body), requireUnsharedInBoundsBytes(names));
export const readFetchV1 = (bound, body, counted) => addon.readFetchV1(bound, requireUnsharedInBoundsBytes(body), requireUnsharedInBoundsBytes(counted));
export const validRefName = (name, deleting) => addon.validRefName(requireUnsharedInBoundsBytes(name), deleting);

export const advertisement = (service, v2, head, refs) => addon.advertisement(service, v2, requireUnsharedInBoundsBytes(head), requireUnsharedInBoundsBytes(refs));

export const pkt = (data) => addon.pkt(requireUnsharedInBoundsBytes(data));
export const sideband = (band, data, packet) => addon.sideband(band, requireUnsharedInBoundsBytes(data), packet);

export const FLUSH = addon.flush();
export const DELIM = addon.delim();

export class PackIngest extends addon.PackIngest {
  constructor(limits, pack) {
    super(limits, requireUnsharedInBoundsBytes(pack));
  }

  step(pack, budget) {
    return super.step(requireUnsharedInBoundsBytes(pack), budget);
  }

  giveBase(kind, data) {
    return super.giveBase(kind, requireUnsharedInBoundsBytes(data));
  }
}

export class ReachWalk extends addon.ReachWalk {
  constructor(limits, targets, scope) {
    super(limits, requireUnsharedInBoundsBytes(targets), scope);
  }

  tips(page) {
    return super.tips(requireUnsharedInBoundsBytes(page));
  }

  answer(answers) {
    return super.answer(requireUnsharedInBoundsBytes(answers));
  }

  reached(ids) {
    return super.reached(requireUnsharedInBoundsBytes(ids));
  }

  mark(stored) {
    return super.mark(requireUnsharedInBoundsBytes(stored));
  }
}

export class CheckWalk extends addon.CheckWalk {
  root(id, mustBe) {
    return super.root(requireUnsharedInBoundsBytes(id), mustBe);
  }

  answer(answers) {
    return super.answer(requireUnsharedInBoundsBytes(answers));
  }

  kept(id, kind, problem) {
    return super.kept(requireUnsharedInBoundsBytes(id), kind, requireUnsharedInBoundsBytes(problem));
  }

  judge(id, kind, blob) {
    return super.judge(requireUnsharedInBoundsBytes(id), kind, requireUnsharedInBoundsBytes(blob));
  }

  reached(ids) {
    return super.reached(requireUnsharedInBoundsBytes(ids));
  }
}

class PlanWalk extends addon.PlanWalk {
  answer(bases) {
    return super.answer(requireUnsharedInBoundsBytes(bases));
  }
}

export class SelectWalk extends addon.SelectWalk {
  constructor(limits, wants, common, includeTag) {
    super(limits, requireUnsharedInBoundsBytes(wants), requireUnsharedInBoundsBytes(common), includeTag);
  }

  answer(answers) {
    return super.answer(requireUnsharedInBoundsBytes(answers));
  }

  page(ids, last) {
    return super.page(requireUnsharedInBoundsBytes(ids), last);
  }

  plan(thin) {
    return Object.setPrototypeOf(super.plan(thin), PlanWalk.prototype);
  }
}
