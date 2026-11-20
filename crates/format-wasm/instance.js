// Binds the glue that wasm-bindgen writes (pkg/, made by scripts/build-wasm.sh) to one instance of
// the module at a time, and makes the binding's interface of it, the Node addon's.
//
// A panic in the Rust is a trap here (wasm32-unknown-unknown cannot unwind), which JavaScript sees
// as a WebAssembly.RuntimeError (told from one a caller's setter or getter threw, which is the
// call's error, by a mark the Rust leaves in its memory: src/lib.rs), and after one the instance's
// memory may be in any state. So the
// call that trapped throws an Error whose code is `wasm.trap`, and the instance is replaced as soon
// as no call into it is running (a getter or a setter that a call ran can call again, and a call
// whose nested call trapped throws `wasm.dead` when it ends, whatever it would have returned or
// thrown, and a new call made meanwhile is refused, `wasm.dead` in words of its own): by
// the time the outermost call returns, the glue's `__wbg_reset_state` (scripts/build-wasm.sh asks
// wasm-bindgen for it) has made a fresh instance from the same compiled module and moved the glue's
// instance id on, so that nothing calls into the dead one again, not even the glue's
// FinalizationRegistry, which frees a collected reader only in the instance that made it. Every
// object of the dead instance throws `wasm.dead` from then on, whatever it is given, but for
// `charged`, which says what its reader had charged when its last call returned, as the addon's
// does after a panic.
//
// It also makes one check of its own, as the addon's loader does: bytes in a typed array over a
// SharedArrayBuffer are refused, `wasm.shared_buffer`, blamed on the host. Here nothing would go
// wrong (the binding copies the bytes before the Rust reads them), but a caller must not be able to
// tell the two bindings apart, and the addon must refuse them.
//
// And it hands the Rust only values the Rust can read without running a caller's code. An
// exception thrown in JavaScript that a Rust frame called crosses that frame without unwinding it
// (wasm32-unknown-unknown cannot unwind), so its drops never run and the instance is left half way
// through a call. A caller's code can run wherever a value is read through a property it can
// redefine: a typed array's `length` (an own property, a subclass's getter), its elements (an
// object made with Uint8Array.prototype), `instanceof` (Symbol.hasInstance, or an array of another
// realm, which fails it), a limit's getter. So the loader reads each of those itself, before the
// Rust runs, with the engine's own getters captured here when this module is first imported: it
// tells a Uint8Array by %TypedArray%.prototype's Symbol.toStringTag getter (which reads the
// array's internal slot, in any realm, and runs nothing), reads its buffer, offset and length with
// %TypedArray%.prototype's getters, tells a SharedArrayBuffer by ArrayBuffer.prototype's
// byteLength getter (which throws for one, whatever its prototype), and hands the Rust a new
// Uint8Array over the same bytes made with the Uint8Array constructor captured here (a Uint8Array
// that a resize of its buffer left out of bounds has a length of 0 by those getters: it is told
// from an empty one by %TypedArray%.prototype.keys, which throws for it, and refused). A
// limits object's five fields are read once, in the addon's order, into an object of their values
// alone. A kind or a special file's name longer than any the Rust takes is handed on as an empty
// one, which the Rust refuses alike, since the glue copies a string into the module's memory
// before the Rust reads it. What the Rust then calls on those values is listed in src/lib.rs.

const TypedArray = Object.getPrototypeOf(Uint8Array.prototype);

// Each getter as a function of its receiver, as Node's own primordials make them: the bound `call`
// calls the getter captured here, whatever a caller later does to the prototypes or to `call`.
const getterOf = (prototype, key) => Function.prototype.call.bind(Object.getOwnPropertyDescriptor(prototype, key).get);
const nameOf = getterOf(TypedArray, Symbol.toStringTag);
const bufferOf = getterOf(TypedArray, "buffer");
const offsetOf = getterOf(TypedArray, "byteOffset");
const lengthOf = getterOf(TypedArray, "length");
const unsharedLength = getterOf(ArrayBuffer.prototype, "byteLength");
const detachedOf = getterOf(ArrayBuffer.prototype, "detached");

// Throws for a typed array that is detached or out of bounds, and runs nothing of a caller's: it
// makes an iterator, which is never stepped.
const inBounds = Function.prototype.call.bind(TypedArray.keys);
const memoryBuffer = getterOf(WebAssembly.Memory.prototype, "buffer");
const u32At = Function.prototype.call.bind(DataView.prototype.getUint32);
const View = DataView;
const Bytes = Uint8Array;

// Whether a value thrown is a WebAssembly.RuntimeError, by the prototype as it is now: `instanceof`
// asks a Symbol.hasInstance that code in the process can define later, to hide a trap.
const isRuntimeError = Function.prototype.call.bind(Object.prototype.isPrototypeOf, WebAssembly.RuntimeError.prototype);
const LIMITS = ["maxPackBytes", "maxObjectBytes", "maxObjects", "maxTotalBytes", "maxBaseBytes"];

// The binding of each glue bound. The glue holds one instance, whoever binds it (its initSync
// returns the one it has), so whether that instance is alive is kept once per glue: a second bind
// returns the first's binding rather than a second record of the same instance, which would stay
// live after a trap through the first, and replace the instance under a call the first has
// running. Returned rather than refused, so that two callers that each bind the same glue (two
// libraries in one bundle) both work, and none can get a binding of its own to misuse. Kept by this
// module: two copies of this file (loaded from two URLs) that bind one glue are two records again,
// so a bundle holds one copy of it, as it holds one of the glue.
const bindings = new WeakMap();

/** An Error of the binding's own, blamed on the host, not a limit. */
const fault = (code, message, options) => Object.assign(new Error(message, options), { code, blame: "host", isLimit: false });

/**
 * The name of the typed array `value` is (`Uint8Array` for a Node Buffer too), or undefined for
 * anything else; an Error if it is one over a SharedArrayBuffer, as the addon's loader refuses any
 * typed array over one.
 */
function typedArrayName(value) {
  const name = nameOf(value);

  if (name === undefined) return undefined;

  try {
    // Throws for a SharedArrayBuffer alone: a typed array's buffer is one or an ArrayBuffer.
    unsharedLength(bufferOf(value));
  } catch {
    throw fault("wasm.shared_buffer", "bytes over a SharedArrayBuffer, which another thread may write, are not read");
  }

  return name;
}

/**
 * What the Rust is handed for bytes JavaScript passed: a new Uint8Array over the same bytes, made
 * here, whose length and elements no caller's code can redefine (an empty one for a detached or
 * empty view, over which a view cannot be made); null for anything that is not a Uint8Array, which
 * the Rust refuses as an argument of the wrong type; or undefined for a Uint8Array that a resize of
 * its buffer left out of bounds, whose length the engine gives as 0, and which the Rust refuses as
 * the addon does, not reads as no bytes.
 */
function plain(value) {
  if (typedArrayName(value) !== "Uint8Array") return null;

  const length = lengthOf(value);

  if (length !== 0) return new Bytes(bufferOf(value), offsetOf(value), length);

  if (!detachedOf(bufferOf(value))) {
    try {
      inBounds(value);
    } catch {
      return undefined;
    }
  }

  return new Bytes(0);
}

/**
 * The length of `bytes`, what `plain` made, read with the engine's getter: the Rust sizes its copy
 * by this number, and never reads `length` through a getter code in the process may have redefined
 * since this module was imported (js-sys's copy_to reads it once more, and traps if it differs).
 */
const sizeOf = (bytes) => (bytes == null ? 0 : lengthOf(bytes));

// The longest name the Rust takes for an object's type ("commit") and for a special file
// ("gitattributes").
const LONGEST_KIND = 6;
const LONGEST_SPECIAL = 13;

/**
 * `name`, or an empty string, which the Rust refuses as it refuses any name it does not know, if it
 * is a string longer than `longest`: the glue copies a string into the module's memory before the
 * Rust reads it, and that memory never shrinks, so a name is not copied in unless its length is
 * bounded first. Anything else is handed on as it is, for the Rust to refuse as not a string.
 */
const named = (name, longest) => (typeof name === "string" && name.length > longest ? "" : name);

/**
 * The fields of `limits`, read here as napi's glue reads them in the addon: in order, each once,
 * through whatever getter or proxy the caller wrote (a getter's error is thrown as it is, and
 * reading a field of null or undefined throws a TypeError), stopping at the first that is not a
 * number, which the Rust refuses. An object of those values alone, which the Rust reads without
 * running anything.
 */
function limitsOf(limits) {
  const read = { __proto__: null };

  for (let i = 0; i < LIMITS.length; i++) {
    const value = limits[LIMITS[i]];

    read[LIMITS[i]] = value;

    if (typeof value !== "number") break;
  }

  return read;
}

/**
 * The binding over `glue`, the module wasm-bindgen's glue made of `module` (the .wasm file's bytes,
 * or a compiled WebAssembly.Module): `api`, its interface; `fresh`, which runs a call of the glue
 * as an export of the interface runs one (for a test build's own exports); and `memoryBytes`, the
 * length of the current instance's memory. A glue already bound returns the binding it has, whatever
 * `module` is: the glue keeps the instance it made first.
 */
export function bind(glue, module) {
  const known = bindings.get(glue);

  if (known !== undefined) return known;

  glue.initSync({ module });

  // Where the Rust's mark of a caller's error lies in the module's memory, the same in every
  // instance of it: the count of calls running when the error the last call returned came from a
  // caller's code, or 0 (src/exports.rs, CALLER_ERROR_AT).
  const markAt = glue.callerErrorMark();

  /**
   * Whether a WebAssembly.RuntimeError that a call just threw is a caller's own (thrown by a setter
   * or a getter and returned by the Rust as that call's error) rather than a trap of the module:
   * read in the memory, not asked of an instance that may have trapped.
   */
  const fromCaller = () => u32At(new View(memoryBuffer(glue.initSync().memory)), markAt, true) === depth;

  // Which instance is current: one more each time one is replaced.
  let generation = 0;
  // Whether the current one trapped, and is not replaced yet: a call into it still runs, or making
  // a fresh one failed.
  let dead = false;
  // How many calls into the current one are running.
  let depth = 0;

  const gone = () => fault("wasm.dead", "this was made by a WebAssembly instance that trapped, which was thrown away");

  /** Whether the instance of generation `made` can be called. */
  const live = (made) => !dead && made === generation;

  /**
   * Replaces the instance that trapped with a fresh one. The glue moves its instance id on before it
   * instantiates, so if that fails (no memory for one) nothing calls into the dead one all the same,
   * and the next call tries again.
   */
  function replace() {
    try {
      glue.__wbg_reset_state();
    } catch {
      return;
    }

    dead = false;
    generation += 1;
  }

  /**
   * Runs `call`, a call into the instance of generation `made`: refused if that instance is dead, its
   * trap made `wasm.trap`, and the instance replaced once the outermost call into it returns.
   */
  function callInto(made, call) {
    if (!live(made)) throw gone();

    depth += 1;

    try {
      const answer = call();

      if (dead) throw gone();

      return answer;
    } catch (e) {
      // A nested call trapped: whatever this one threw, and whatever the dead instance's memory
      // says of it (the trap left the Rust's count of open calls too high for the mark to be read).
      if (dead) throw gone();

      if (isRuntimeError(e) && !fromCaller()) {
        dead = true;

        throw fault("wasm.trap", `the WebAssembly instance trapped (${e.message}), and is thrown away`, { cause: e });
      }

      throw e;
    } finally {
      depth -= 1;

      if (dead && depth === 0) replace();
    }
  }

  /**
   * Runs `call` on the current instance, replacing it first if it trapped and replacing it failed;
   * refused, in words of its own for each, if replacing it fails again, or if it trapped in a call
   * that is still running, which has to return before it is replaced.
   */
  function fresh(call) {
    if (dead && depth === 0) {
      replace();

      if (dead) throw fault("wasm.dead", "the WebAssembly instance trapped, and a fresh one could not be made: the next call tries again");
    }

    if (dead) throw fault("wasm.dead", "the WebAssembly instance trapped in a call that is still running, and is replaced when that call returns");

    return callInto(generation, call);
  }

  /** Runs `call` with what the Rust is handed for `value`'s bytes and their length, as an export. */
  function withBytes(value, call) {
    const bytes = plain(value);

    return fresh(() => call(bytes, sizeOf(bytes)));
  }

  class PackIngest {
    #made;
    #reader;
    // What the reader said it had charged when a call into it last returned or threw.
    #charged = 0;

    // In the addon's order: its loader refuses a shared buffer first, then napi's glue reads the
    // limits, whose getters may move the pack's buffer, then the pack, as it is by then.
    constructor(limits, pack) {
      typedArrayName(pack);

      const read = limitsOf(limits);
      const bytes = plain(pack);

      fresh(() => {
        this.#made = generation;
        this.#reader = new glue.PackIngest(read, bytes, sizeOf(bytes));
      });
      this.#remember();
    }

    step(budget) {
      return this.#call(() => this.#reader.step(budget));
    }

    giveBase(kind, data) {
      // A dead reader says so whatever it is given, before its bytes are looked at.
      if (!live(this.#made)) throw gone();

      const bytes = plain(data);

      this.#charging(() => this.#reader.giveBase(named(kind, LONGEST_KIND), bytes, sizeOf(bytes)));
    }

    noBase() {
      this.#charging(() => this.#reader.noBase());
    }

    charged() {
      return live(this.#made) ? this.#charging(() => this.#reader.charged()) : this.#charged;
    }

    close() {
      return callInto(this.#made, () => this.#reader.close());
    }

    /** Runs `call` on the reader, then keeps what the reader has charged, whether it returned or threw. */
    #call(call) {
      try {
        return callInto(this.#made, call);
      } finally {
        this.#remember();
      }
    }

    /**
     * Runs `call` on the reader, a call of the binding's that returns what the reader has charged
     * (giveBase, noBase and charged), and keeps that; if it threw, keeps what the reader says.
     */
    #charging(call) {
      let charged;

      try {
        charged = callInto(this.#made, call);
      } catch (e) {
        this.#remember();

        throw e;
      }

      this.#charged = charged;

      return charged;
    }

    /** Asks the reader what it has charged, if its instance is live and no other call on it runs. */
    #remember() {
      if (!live(this.#made)) return;

      try {
        this.#charged = callInto(this.#made, () => this.#reader.charged());
      } catch {
        // `wasm.busy`: the call on this reader that is running keeps its charge when it ends.
      }
    }
  }

  const api = {
    MAX_SIZE: fresh(() => glue.maxSize()),
    hashObject: (kind, data) => withBytes(data, (bytes, length) => glue.hashObject(named(kind, LONGEST_KIND), bytes, length)),
    checkObject: (kind, data) => withBytes(data, (bytes, length) => glue.checkObject(named(kind, LONGEST_KIND), bytes, length)),
    specialFiles: (tree) => withBytes(tree, (bytes, length) => glue.specialFiles(bytes, length)),
    checkSpecial: (kind, blob) => withBytes(blob, (bytes, length) => glue.checkSpecial(named(kind, LONGEST_SPECIAL), bytes, length)),
    isDotGit: (name) => withBytes(name, (bytes, length) => glue.isDotGit(bytes, length)),
    PackIngest,
  };

  const binding = { api, fresh, memoryBytes: () => glue.initSync().memory.buffer.byteLength };

  bindings.set(glue, binding);

  return binding;
}
