// Binds the glue that wasm-bindgen writes (pkg/, made by scripts/build-wasm.sh) to one instance of
// the module at a time, and makes the binding's interface of it, the Node addon's.
//
// A panic in the Rust is a trap here (wasm32-unknown-unknown cannot unwind), which JavaScript sees
// as a WebAssembly.RuntimeError, and after one the instance's memory may be in any state. So the
// call that trapped throws an Error whose code is `wasm.trap`, the instance is dead from then on,
// and every object made from it throws `wasm.dead`. The next call that needs no object of an old
// instance (an export, or `new PackIngest`) gets a fresh one, made from the same compiled module by
// the glue's `__wbg_reset_state` (scripts/build-wasm.sh asks wasm-bindgen for it), once no call into
// the dead one is still running: a getter or a setter that a call ran can call again, and a call
// whose nested call trapped throws `wasm.dead` when it ends, whatever it would have returned.
//
// It also makes one check of its own, as the addon's loader does: bytes in a typed array over a
// SharedArrayBuffer are refused, `wasm.shared_buffer`, blamed on the host. Here nothing would go
// wrong (the binding copies the bytes before the Rust reads them), but a caller must not be able to
// tell the two bindings apart, and the addon must refuse them.

// The typed arrays' own `buffer` getter, which a subclass cannot override, and a brand check of a
// SharedArrayBuffer (its `byteLength` getter throws for any other value), in plain JavaScript, so
// that this file needs nothing of Node's.
const bufferOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "buffer").get;
const sharedLength = globalThis.SharedArrayBuffer && Object.getOwnPropertyDescriptor(globalThis.SharedArrayBuffer.prototype, "byteLength").get;

/** An Error of the binding's own, blamed on the host, not a limit. */
const fault = (code, message, options) => Object.assign(new Error(message, options), { code, blame: "host", isLimit: false });

/** `bytes` as it is, or an Error if it is a typed array over a SharedArrayBuffer. Anything else is the binding's to refuse. */
function unshared(bytes) {
  if (sharedLength === undefined) return bytes;

  let buffer;

  try {
    buffer = bufferOf.call(bytes);
  } catch {
    return bytes;
  }

  // An ArrayBuffer, as nearly every buffer is, needs no more: the check below throws for one, and
  // an exception on every call doubled the time to hash a small blob. A SharedArrayBuffer whose
  // prototype was made ArrayBuffer's would pass here, which is harmless in this binding: it reads
  // a copy of the bytes, as it reads every buffer.
  if (buffer instanceof ArrayBuffer) return bytes;

  try {
    sharedLength.call(buffer);
  } catch {
    return bytes;
  }

  throw fault("wasm.shared_buffer", "bytes over a SharedArrayBuffer, which another thread may write, are not read");
}

/**
 * The binding over `glue`, the module wasm-bindgen's glue made of `module` (the .wasm file's bytes,
 * or a compiled WebAssembly.Module): `api`, its interface; `fresh`, which runs a call of the glue
 * as an export of the interface runs one (for a test build's own exports); and `memoryBytes`, the
 * length of the current instance's memory.
 */
export function bind(glue, module) {
  glue.initSync({ module });

  // Which instance is current: one more each time one is replaced.
  let generation = 0;
  // Whether the current one trapped.
  let dead = false;
  // How many calls into the current one are running.
  let depth = 0;

  const gone = () => fault("wasm.dead", "this was made by a WebAssembly instance that trapped, which was thrown away");

  /** Runs `call`, a call into the instance of generation `made`. */
  function on(made, call) {
    if (dead || made !== generation) throw gone();

    depth += 1;

    try {
      const answer = call();

      if (dead) throw gone();

      return answer;
    } catch (e) {
      if (e instanceof WebAssembly.RuntimeError) {
        dead = true;

        throw fault("wasm.trap", `the WebAssembly instance trapped (${e.message}), and is thrown away`, { cause: e });
      }

      if (dead) throw gone();

      throw e;
    } finally {
      depth -= 1;
    }
  }

  /** Runs `call` on the current instance, a fresh one if the last one trapped and no call into it runs. */
  function fresh(call) {
    if (dead && depth === 0) {
      glue.__wbg_reset_state();
      dead = false;
      generation += 1;
    }

    return on(generation, call);
  }

  class PackIngest {
    #made;
    #reader;

    constructor(limits, pack) {
      const bytes = unshared(pack);

      fresh(() => {
        this.#made = generation;
        this.#reader = new glue.PackIngest(limits, bytes);
      });
    }

    step(budget) {
      return on(this.#made, () => this.#reader.step(budget));
    }

    giveBase(kind, data) {
      const bytes = unshared(data);

      return on(this.#made, () => this.#reader.giveBase(kind, bytes));
    }

    noBase() {
      return on(this.#made, () => this.#reader.noBase());
    }

    charged() {
      return on(this.#made, () => this.#reader.charged());
    }

    close() {
      return on(this.#made, () => this.#reader.close());
    }
  }

  const api = {
    MAX_SIZE: fresh(() => glue.maxSize()),
    hashObject: (kind, data) => fresh(() => glue.hashObject(kind, unshared(data))),
    checkObject: (kind, data) => fresh(() => glue.checkObject(kind, unshared(data))),
    specialFiles: (tree) => fresh(() => glue.specialFiles(unshared(tree))),
    checkSpecial: (kind, blob) => fresh(() => glue.checkSpecial(kind, unshared(blob))),
    isDotGit: (name) => fresh(() => glue.isDotGit(unshared(name))),
    PackIngest,
  };

  return { api, fresh, memoryBytes: () => glue.initSync().memory.buffer.byteLength };
}
