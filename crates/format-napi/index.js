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

function checkedBytes(bytes) {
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
export const hashObject = (kind, data) => addon.hashObject(kind, checkedBytes(data));
export const commitParents = (data) => addon.commitParents(checkedBytes(data));
export const isDotGit = (name) => addon.isDotGit(checkedBytes(name));
export const tagTarget = (z, cut) => addon.tagTarget(checkedBytes(z), cut);
export const readPush = (bound, body, counted) => addon.readPush(bound, checkedBytes(body), checkedBytes(counted));
export const readFetchV2 = (bound, body, counted) => addon.readFetchV2(bound, checkedBytes(body), checkedBytes(counted));
export const refsWanted = (bound, body, names) => addon.refsWanted(bound, checkedBytes(body), checkedBytes(names));
export const readFetchV1 = (bound, body, counted) => addon.readFetchV1(bound, checkedBytes(body), checkedBytes(counted));
export const validRefName = (name, deleting) => addon.validRefName(checkedBytes(name), deleting);

export const advertisement = (service, v2, head, refs) => addon.advertisement(service, v2, checkedBytes(head), checkedBytes(refs));

export const pkt = (data) => addon.pkt(checkedBytes(data));
export const sideband = (band, data, packet) => addon.sideband(band, checkedBytes(data), packet);

export const FLUSH = addon.flush();
export const DELIM = addon.delim();

export class PackIngest extends addon.PackIngest {
  constructor(limits, pack) {
    super(limits, checkedBytes(pack));
  }

  step(pack, budget) {
    return super.step(checkedBytes(pack), budget);
  }

  giveBase(kind, data) {
    return super.giveBase(kind, checkedBytes(data));
  }
}

export class ReachWalk extends addon.ReachWalk {
  constructor(limits, targets, scope) {
    super(limits, checkedBytes(targets), scope);
  }

  tips(page) {
    return super.tips(checkedBytes(page));
  }

  answer(answers) {
    return super.answer(checkedBytes(answers));
  }

  reached(ids) {
    return super.reached(checkedBytes(ids));
  }

  mark(stored) {
    return super.mark(checkedBytes(stored));
  }
}

export class CheckWalk extends addon.CheckWalk {
  root(id, mustBe) {
    return super.root(checkedBytes(id), mustBe);
  }

  answer(answers) {
    return super.answer(checkedBytes(answers));
  }

  kept(id, kind, problem) {
    return super.kept(checkedBytes(id), kind, checkedBytes(problem));
  }

  judge(id, kind, blob) {
    return super.judge(checkedBytes(id), kind, checkedBytes(blob));
  }

  reached(ids) {
    return super.reached(checkedBytes(ids));
  }
}

class PlanWalk extends addon.PlanWalk {
  answer(bases) {
    return super.answer(checkedBytes(bases));
  }
}

export class SelectWalk extends addon.SelectWalk {
  constructor(limits, wants, common, includeTag) {
    super(limits, checkedBytes(wants), checkedBytes(common), includeTag);
  }

  answer(answers) {
    return super.answer(checkedBytes(answers));
  }

  page(ids, last) {
    return super.page(checkedBytes(ids), last);
  }

  plan(thin) {
    return Object.setPrototypeOf(super.plan(thin), PlanWalk.prototype);
  }
}
