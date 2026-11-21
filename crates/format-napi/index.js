// Loads the addon that scripts/build-addon.sh builds beside this file. ES modules cannot import a
// .node file, so it is required; a missing one throws here, when this module is first imported.
//
// It makes one check of its own, before the addon reads bytes: a typed array over a
// SharedArrayBuffer is refused, since another thread may write it while the core reads it.
// napi-rs 2 cannot tell that buffer from an ArrayBuffer (Node 24's napi_get_arraybuffer_info
// reads either), so the check is here, as the core's errors are made: an Error with a code of its
// own, blamed on the host, which passes the bytes.
//
// It also rejects views left out of bounds by a resize. Node 26 reports those to N-API
// with the same offset and length as an empty view.
import { createRequire } from "node:module";
import { types } from "node:util";

const addon = createRequire(import.meta.url)("./grove-format.node");

// The typed arrays' own getters, which a subclass cannot override, each as a function of its
// receiver, captured when this module is first imported.
const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const intrinsicGetterOf = (prototype, key) => Function.prototype.call.bind(Object.getOwnPropertyDescriptor(prototype, key).get);
const typedArrayBufferOf = intrinsicGetterOf(TypedArrayPrototype, "buffer");
const typedArrayLengthOf = intrinsicGetterOf(TypedArrayPrototype, "length");
const typedArrayTagOf = intrinsicGetterOf(TypedArrayPrototype, Symbol.toStringTag);
const isArrayBufferDetached = intrinsicGetterOf(ArrayBuffer.prototype, "detached");

// Throws for a typed array that is detached or out of bounds, and runs nothing of a caller's: it
// makes an iterator, which is never stepped.
const assertTypedArrayInBounds = Function.prototype.call.bind(TypedArrayPrototype.keys);

/** Whether `bytes`, a typed array not over a SharedArrayBuffer, is a Uint8Array that a resize of its buffer left out of bounds. */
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

// The refs an advertisement lists cross as two buffers, packed so: `head` is HEAD's target's id in
// 40 hex digits (40 zeros if it does not exist), then the target's full name; `refs` is, for each
// ref in the order to list them, its id in 40 hex digits, its peeled object's in 40 hex digits (40
// zeros for none), then its name and a NUL. This is the one place that says so: the addon, its
// types and format/requests.ts point here.
export const advertisement = (service, v2, head, refs) => addon.advertisement(service, v2, requireUnsharedInBoundsBytes(head), requireUnsharedInBoundsBytes(refs));

export const pkt = (data) => addon.pkt(requireUnsharedInBoundsBytes(data));
export const sideband = (band, data, packet) => addon.sideband(band, requireUnsharedInBoundsBytes(data), packet);

// The flush-pkt and the delim-pkt, made once by the core.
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

// A plan, which only a selection's `plan` makes: its class is not exported, and napi's has no
// constructor. The loader's methods are put on the one the addon returns.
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
