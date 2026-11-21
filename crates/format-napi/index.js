import { createRequire } from "node:module";
import { types } from "node:util";

const addon = createRequire(import.meta.url)("./grove-format.node");

const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const intrinsicGetterOf = (prototype, key) => Function.prototype.call.bind(Object.getOwnPropertyDescriptor(prototype, key).get);
const typedArrayBufferOf = intrinsicGetterOf(TypedArrayPrototype, "buffer");
const typedArrayLengthOf = intrinsicGetterOf(TypedArrayPrototype, "length");
const typedArrayTagOf = intrinsicGetterOf(TypedArrayPrototype, Symbol.toStringTag);
const isArrayBufferDetached = intrinsicGetterOf(ArrayBuffer.prototype, "detached");

const checkInBoundsWithoutUserCode = Function.prototype.call.bind(TypedArrayPrototype.keys);

function isResizedOutOfBoundsUint8Array(bytes) {
  if (typedArrayTagOf(bytes) !== "Uint8Array" || typedArrayLengthOf(bytes) !== 0 || isArrayBufferDetached(typedArrayBufferOf(bytes))) return false;

  try {
    checkInBoundsWithoutUserCode(bytes);
  } catch {
    return true;
  }

  return false;
}

function unsharedInBounds(bytes) {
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
export const hashObject = (kind, data) => addon.hashObject(kind, unsharedInBounds(data));
export const commitParents = (data) => addon.commitParents(unsharedInBounds(data));
export const isDotGit = (name) => addon.isDotGit(unsharedInBounds(name));
export const tagTarget = (z, cut) => addon.tagTarget(unsharedInBounds(z), cut);
export const readPush = (bound, body, counted) => addon.readPush(bound, unsharedInBounds(body), unsharedInBounds(counted));
export const readFetchV2 = (bound, body, counted) => addon.readFetchV2(bound, unsharedInBounds(body), unsharedInBounds(counted));
export const refsWanted = (bound, body, names) => addon.refsWanted(bound, unsharedInBounds(body), unsharedInBounds(names));
export const readFetchV1 = (bound, body, counted) => addon.readFetchV1(bound, unsharedInBounds(body), unsharedInBounds(counted));
export const validRefName = (name, deleting) => addon.validRefName(unsharedInBounds(name), deleting);

export const advertisement = (service, v2, head, refs) => addon.advertisement(service, v2, unsharedInBounds(head), unsharedInBounds(refs));

export const pkt = (data) => addon.pkt(unsharedInBounds(data));
export const sideband = (band, data, packet) => addon.sideband(band, unsharedInBounds(data), packet);

export const FLUSH = addon.flush();
export const DELIM = addon.delim();

export class PackIngest extends addon.PackIngest {
  constructor(limits, pack) {
    super(limits, unsharedInBounds(pack));
  }

  step(pack, budget) {
    return super.step(unsharedInBounds(pack), budget);
  }

  giveBase(kind, data) {
    return super.giveBase(kind, unsharedInBounds(data));
  }
}

export class ReachWalk extends addon.ReachWalk {
  constructor(limits, targets, scope) {
    super(limits, unsharedInBounds(targets), scope);
  }

  tips(page) {
    return super.tips(unsharedInBounds(page));
  }

  answer(answers) {
    return super.answer(unsharedInBounds(answers));
  }

  reached(ids) {
    return super.reached(unsharedInBounds(ids));
  }

  mark(stored) {
    return super.mark(unsharedInBounds(stored));
  }
}

export class CheckWalk extends addon.CheckWalk {
  root(id, mustBe) {
    return super.root(unsharedInBounds(id), mustBe);
  }

  answer(answers) {
    return super.answer(unsharedInBounds(answers));
  }

  kept(id, kind, problem) {
    return super.kept(unsharedInBounds(id), kind, unsharedInBounds(problem));
  }

  judge(id, kind, blob) {
    return super.judge(unsharedInBounds(id), kind, unsharedInBounds(blob));
  }

  reached(ids) {
    return super.reached(unsharedInBounds(ids));
  }
}

class PlanWalk extends addon.PlanWalk {
  answer(bases) {
    return super.answer(unsharedInBounds(bases));
  }
}

export class SelectWalk extends addon.SelectWalk {
  constructor(limits, wants, common, includeTag) {
    super(limits, unsharedInBounds(wants), unsharedInBounds(common), includeTag);
  }

  answer(answers) {
    return super.answer(unsharedInBounds(answers));
  }

  page(ids, last) {
    return super.page(unsharedInBounds(ids), last);
  }

  plan(thin) {
    return Object.setPrototypeOf(super.plan(thin), PlanWalk.prototype);
  }
}
