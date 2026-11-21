// Loads the addon that scripts/build-addon.sh builds beside this file. ES modules cannot import a
// .node file, so it is required; a missing one throws here, when this module is first imported.
//
// It makes one check of its own, before the addon reads bytes: a typed array over a
// SharedArrayBuffer is refused, since another thread may write it while the core reads it.
// napi-rs 2 cannot tell that buffer from an ArrayBuffer (Node 24's napi_get_arraybuffer_info
// reads either), so the check is here, as the core's errors are made: an Error with a code of its
// own, blamed on the host, which passes the bytes.
//
// And it tells the addon of one thing napi cannot: a Uint8Array that a resize of its buffer left
// out of bounds. The engine gives such a view a length of 0 and the offset it was made with, so
// the addon refuses one that begins past its buffer's end ("ends past its buffer") and would read
// one that begins before it as no bytes. The loader hands the addon, for any such view, one that
// begins past its buffer's end, which the addon refuses where and as it refuses that.
import { createRequire } from "node:module";
import { types } from "node:util";

const addon = createRequire(import.meta.url)("./grove-format.node");

// The typed arrays' own getters, which a subclass cannot override, each as a function of its
// receiver, captured when this module is first imported.
const TypedArray = Object.getPrototypeOf(Uint8Array.prototype);
const getterOf = (prototype, key) => Function.prototype.call.bind(Object.getOwnPropertyDescriptor(prototype, key).get);
const bufferOf = getterOf(TypedArray, "buffer");
const lengthOf = getterOf(TypedArray, "length");
const nameOf = getterOf(TypedArray, Symbol.toStringTag);
const detachedOf = getterOf(ArrayBuffer.prototype, "detached");

// Throws for a typed array that is detached or out of bounds, and runs nothing of a caller's: it
// makes an iterator, which is never stepped.
const inBounds = Function.prototype.call.bind(TypedArray.keys);

/** A Uint8Array that begins past the end of its buffer, which no caller holds. */
const PAST_ITS_BUFFER = (() => {
  const buffer = new ArrayBuffer(8, { maxByteLength: 8 });
  const view = new Uint8Array(buffer, 4, 4);

  buffer.resize(2);

  return view;
})();

/** Whether `bytes`, a typed array not over a SharedArrayBuffer, is a Uint8Array that a resize of its buffer left out of bounds. */
function outOfBounds(bytes) {
  if (nameOf(bytes) !== "Uint8Array" || lengthOf(bytes) !== 0 || detachedOf(bufferOf(bytes))) return false;

  try {
    inBounds(bytes);
  } catch {
    return true;
  }

  return false;
}

/**
 * `bytes` as it is; an Error if it is a typed array over a SharedArrayBuffer; or, for a Uint8Array
 * out of bounds, one the addon refuses as that. Anything else is the addon's to refuse.
 */
function unshared(bytes) {
  if (!types.isTypedArray(bytes)) return bytes;

  if (types.isSharedArrayBuffer(bufferOf(bytes))) {
    throw Object.assign(new Error("bytes over a SharedArrayBuffer, which another thread may write, are not read"), {
      code: "napi.shared_buffer",
      blame: "host",
      isLimit: false,
    });
  }

  return outOfBounds(bytes) ? PAST_ITS_BUFFER : bytes;
}

export const MAX_SIZE = addon.MAX_SIZE;
export const hashObject = (kind, data) => addon.hashObject(kind, unshared(data));
export const commitParents = (data) => addon.commitParents(unshared(data));
export const checkObject = (kind, data) => addon.checkObject(kind, unshared(data));
export const specialFiles = (tree) => addon.specialFiles(unshared(tree));
export const checkSpecial = (kind, blob) => addon.checkSpecial(kind, unshared(blob));
export const isDotGit = (name) => addon.isDotGit(unshared(name));
export const readPush = (bound, body, counted) => addon.readPush(bound, unshared(body), unshared(counted));
export const readFetchV2 = (bound, body, counted) => addon.readFetchV2(bound, unshared(body), unshared(counted));
export const refsWanted = (bound, body, names) => addon.refsWanted(bound, unshared(body), unshared(names));
export const readFetchV1 = (bound, body, counted) => addon.readFetchV1(bound, unshared(body), unshared(counted));
export const validRefName = (name, deleting) => addon.validRefName(unshared(name), deleting);

// The refs an advertisement lists cross as two buffers, packed so: `head` is HEAD's target's id in
// 40 hex digits (40 zeros if it does not exist), then the target's full name; `refs` is, for each
// ref in the order to list them, its id in 40 hex digits, its peeled object's in 40 hex digits (40
// zeros for none), then its name and a NUL. This is the one place that says so: the addon, its
// types and format/requests.ts point here.
export const advertisement = (service, v2, head, refs) => addon.advertisement(service, v2, unshared(head), unshared(refs));

export const pkt = (data) => addon.pkt(unshared(data));
export const sideband = (band, data, packet) => addon.sideband(band, unshared(data), packet);

// The flush-pkt and the delim-pkt, made once by the core.
export const FLUSH = addon.flush();
export const DELIM = addon.delim();

export class PackIngest extends addon.PackIngest {
  constructor(limits, pack) {
    super(limits, unshared(pack));
  }

  giveBase(kind, data) {
    return super.giveBase(kind, unshared(data));
  }
}

export class ReachWalk extends addon.ReachWalk {
  constructor(limits, targets, scope) {
    super(limits, unshared(targets), scope);
  }

  tips(page) {
    return super.tips(unshared(page));
  }

  answer(answers) {
    return super.answer(unshared(answers));
  }

  reached(ids) {
    return super.reached(unshared(ids));
  }

  mark(stored) {
    return super.mark(unshared(stored));
  }
}

export class CheckWalk extends addon.CheckWalk {
  root(id, mustBe) {
    return super.root(unshared(id), mustBe);
  }

  answer(answers) {
    return super.answer(unshared(answers));
  }

  kept(id, kind, problem) {
    return super.kept(unshared(id), kind, unshared(problem));
  }

  judge(id, kind, blob) {
    return super.judge(unshared(id), kind, unshared(blob));
  }

  reached(ids) {
    return super.reached(unshared(ids));
  }
}

// A plan, which only a selection's `plan` makes: its class is not exported, and napi's has no
// constructor. The loader's methods are put on the one the addon returns.
class PlanWalk extends addon.PlanWalk {
  answer(bases) {
    return super.answer(unshared(bases));
  }
}

export class SelectWalk extends addon.SelectWalk {
  constructor(limits, wants, common, includeTag) {
    super(limits, unshared(wants), unshared(common), includeTag);
  }

  answer(answers) {
    return super.answer(unshared(answers));
  }

  page(ids, last) {
    return super.page(unshared(ids), last);
  }

  plan(thin) {
    return Object.setPrototypeOf(super.plan(thin), PlanWalk.prototype);
  }
}
