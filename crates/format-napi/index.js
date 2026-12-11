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

function unshared(bytes) {
  if (!types.isTypedArray(bytes)) return bytes;

  if (types.isSharedArrayBuffer(typedArrayBufferOf(bytes))) {
    throw Object.assign(new Error("bytes over a SharedArrayBuffer, which another thread may write, are not read"), {
      code: "napi.shared_buffer",
      blame: "host",
      isLimit: false,
    });
  }

  return bytes;
}

function inBounds(bytes) {
  if (types.isTypedArray(bytes) && isResizedOutOfBoundsUint8Array(bytes)) throw Object.assign(new Error("a Uint8Array that ends past its buffer"), { code: "InvalidArg" });

  return bytes;
}

const unsharedInBounds = (bytes) => inBounds(unshared(bytes));

function readRequest(read, bound, body, other) {
  unshared(body);
  unshared(other);
  const options = bound == null ? bound : { lines: bound.lines, bytes: bound.bytes };

  return read(options, inBounds(body), inBounds(other));
}

export const MAX_SIZE = addon.MAX_SIZE;
export const hashObject = (kind, data) => addon.hashObject(kind, unsharedInBounds(data));
export const commitParents = (data) => addon.commitParents(unsharedInBounds(data));
export const isDotGit = (name) => addon.isDotGit(unsharedInBounds(name));
export const tagTarget = (z, cut) => addon.tagTarget(unsharedInBounds(z), cut);

export const applyDelta = (base, delta, max) => {
  unshared(base);
  unshared(delta);

  return addon.applyDelta(inBounds(base), inBounds(delta), max);
};

export const readPush = (bound, body, counted) => readRequest(addon.readPush, bound, body, counted);
export const readFetchV2 = (bound, body, counted) => readRequest(addon.readFetchV2, bound, body, counted);
export const refsWanted = (bound, body, names) => readRequest(addon.refsWanted, bound, body, names);
export const readFetchV1 = (bound, body, counted) => readRequest(addon.readFetchV1, bound, body, counted);
export const validRefName = (name, deleting) => addon.validRefName(unsharedInBounds(name), deleting);

export const advertisement = (service, v2, head, refs) => addon.advertisement(service, v2, unsharedInBounds(head), unsharedInBounds(refs));

export const pkt = (data) => addon.pkt(unsharedInBounds(data));
export const sideband = (band, data, packet) => addon.sideband(band, unsharedInBounds(data), packet);

export const FLUSH = addon.flush();
export const DELIM = addon.delim();

export class PackStream extends addon.PackStream {
  constructor(limits) {
    const options = limits == null ? limits : {
      maxPackBytes: limits.maxPackBytes,
      maxObjectBytes: limits.maxObjectBytes,
      maxObjects: limits.maxObjects,
      maxTotalBytes: limits.maxTotalBytes,
      maxBaseBytes: limits.maxBaseBytes,
    };

    super(options);
  }

  feed(bytes, budget) {
    return super.feed(unsharedInBounds(bytes), budget);
  }

  read(bytes) {
    return super.read(unsharedInBounds(bytes));
  }

  giveBase(kind, data) {
    return super.giveBase(kind, unsharedInBounds(data));
  }
}

export class ReachWalk extends addon.ReachWalk {
  constructor(limits, targets, scope) {
    unshared(targets);
    const options = limits == null ? limits : { maxBytes: limits.maxBytes };

    super(options, inBounds(targets), scope);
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

  offer(bodies) {
    return super.offer(unsharedInBounds(bodies));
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
    unshared(wants);
    unshared(common);
    const options = limits == null ? limits : { maxBytes: limits.maxBytes };

    super(options, inBounds(wants), inBounds(common), includeTag);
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
