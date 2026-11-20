// Loads the addon that scripts/build-addon.sh builds beside this file. ES modules cannot import a
// .node file, so it is required; a missing one throws here, when this module is first imported.
//
// It makes one check of its own, before the addon reads bytes: a typed array over a
// SharedArrayBuffer is refused, since another thread may write it while the core reads it.
// napi-rs 2 cannot tell that buffer from an ArrayBuffer (Node 24's napi_get_arraybuffer_info
// reads either), so the check is here, as the core's errors are made: an Error with a code of its
// own, blamed on the host, which passes the bytes.
import { createRequire } from "node:module";
import { types } from "node:util";

const addon = createRequire(import.meta.url)("./grove-format.node");

// The typed arrays' own `buffer` getter, which a subclass cannot override.
const bufferOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "buffer").get;

/** `bytes` as it is, or an Error if it is a typed array over a SharedArrayBuffer. Anything else is the addon's to refuse. */
function unshared(bytes) {
  if (types.isTypedArray(bytes) && types.isSharedArrayBuffer(bufferOf.call(bytes))) {
    throw Object.assign(new Error("bytes over a SharedArrayBuffer, which another thread may write, are not read"), {
      code: "napi.shared_buffer",
      blame: "host",
      isLimit: false,
    });
  }

  return bytes;
}

export const MAX_SIZE = addon.MAX_SIZE;
export const hashObject = (kind, data) => addon.hashObject(kind, unshared(data));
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
// types and the switch point here.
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
