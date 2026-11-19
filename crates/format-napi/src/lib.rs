//! `grove-format` as a Node addon. Each export translates JavaScript's values into the core's,
//! calls the core, and translates the answer back: no check, no limit and no decision lives
//! here, so the WebAssembly binding to come behaves the same.
//!
//! An error reaches JavaScript as an `Error` with the core's `code`, `causeCode` when it wraps
//! another error, `blame` (`input`, `limit` or `host`), `isLimit`, and the core's message (its
//! `Display`), all made by [`thrown`]. A panic does not reach Node: everything an export does
//! once napi's glue has converted its arguments (translating them, calling the core, and making
//! the value JavaScript gets back) runs inside [`unwound`], and a panic becomes an `Error` whose
//! code is [`PANIC`].
//!
//! [`PackIngest`] is the one value JavaScript keeps between calls: it owns its reader, which
//! owns a copy of the pack. [`PackIngest::close`] frees the reader at once, and the core drops
//! it when the read ends; V8 is told of the copy while it is held, so that a caller who forgets
//! to close one is collected under the right pressure. A method of it that panics, or whose
//! batch cannot be made a JavaScript value, leaves it poisoned: every later call but `charged`
//! throws [`Fault::Poisoned`]'s code. After `close`, every call but `charged` throws
//! [`Fault::Closed`]'s. `charged` says what the reader had charged when a call into it last
//! returned, which is kept beside the reader, so that throwing the reader away loses only what a
//! call that panicked charged.
//!
//! The addon stays sound and alive whatever bytes a push holds and whatever the store calls, in
//! whatever order. Against code already running in the server's process that redefines a
//! prototype it keeps its memory sound (the two rules below) but not the shape of what it
//! throws, and in one case not the process: a setter on `Object.prototype` for `code` that
//! throws makes a call throw the setter's error, in a debug build and a release build alike
//! ([`unwound`] says how), but makes a debug build abort when the `Error` is one napi's glue
//! makes before the addon runs (for an argument of the wrong type), whose `debug_assert` panics
//! outside any catch.
//!
//! JavaScript can run during a method (a setter on `Object.prototype` for a name the batch's
//! objects get, or for an `Error`'s `code`, runs as the addon sets it, and making an `Error`
//! calls `Error.prototype.toString`) and call the same reader
//! again, and napi-rs 2 checks nothing when it makes `self` of a call. So every method takes
//! `&self`, and the reader's state is in a `RefCell` each method borrows for its whole length: a
//! call made while one runs on the same reader throws [`Fault::Busy`]'s code and changes nothing.
//!
//! Bytes JavaScript hands in are read where they lie, during the call, and copied by the core
//! where it keeps them (the pack, a base given); the loader refuses bytes over a
//! `SharedArrayBuffer` before they get here ([`read`] says why there).
//! Nothing that can run JavaScript happens while a slice of JavaScript's bytes is alive, since
//! JavaScript could detach the buffer under it: inside [`read`]'s borrow only the core runs and
//! only Rust values are made (an answer, a core error kept as a value, a list of special files),
//! and JavaScript values are made after it ends. So the constructor takes its limits, whose
//! getters a caller may write, before the pack. Bytes going out are moved, not copied here:
//! each `Vec` the core returns becomes the memory of a JavaScript `ArrayBuffer`, which frees it
//! when collected. The core hands on every vector with a capacity of its length, having copied
//! it, fallibly, where it had allocated more (a deflated body, an inflated object's spare byte),
//! so JavaScript holds no room it cannot see.
//!
//! What the addon allocates in Rust beside the core (whose allocations AGENTS.md states): napi's
//! glue makes a `String` of a type's or a special file's name (which the store passes, at most
//! 13 bytes), a C string of each of the five names it reads of a [`PackLimits`], and a box for a
//! [`PackIngest`], once a read; when it makes a [`PackIngest`] (`CallbackInfo::_construct` in
//! napi-rs 2.16.17's `bindgen_runtime/callback_info.rs`), a reference-counted cell for the
//! instance's finalizer (an `Rc`, 32 bytes on 64 bits), freed when V8 collects the instance
//! (`raw_finalize_unchecked`), and an entry in a thread-local `HashMap` of every instance
//! (`REFERENCE_MAP`, `Reference::add_ref` in `js_values/value_ref.rs`), removed then too, whose
//! table may grow, and never shrinks, to hold the most instances alive at once on the thread
//! (one per reader not yet collected, closed or not): both are bounded by readers, not by a
//! pack's objects; for each non-empty byte vector it hands out, a box of 16 bytes
//! (`Env::create_arraybuffer_with_data`; up to three an object, so a batch's are bounded by its
//! objects, which its budget bounds), freed with the vector when V8 collects its `ArrayBuffer`;
//! for `specialFiles`, the list of a tree's special files, grown fallibly one entry a special
//! file (so bounded by the tree's entries) and freed before the call returns;
//! and an error or a panic, its message. No id or type name is written to the heap: each is made
//! a JavaScript string from the stack or a static name.
//!
//! A test holds a step to that: `test/allocations.test.ts` counts, in the counting build
//! (feature `counting`, `scripts/build-addon.sh --counting`, whose global allocator is
//! `crates/format-alloc-tests`'), every Rust allocation from JavaScript's call of `step` to its
//! return but the core's own, napi's glue for the method included, and requires a box of 16
//! bytes for each byte vector handed out and nothing else. The rest of the list rests on reading
//! napi-rs 2.16.17's source, at the functions named.

use grove_format::fsck::{self, Special, SpecialFile};
use grove_format::object::{ObjectType, hash};
use grove_format::pack::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Limits, Next};
use grove_format::{Blame, CodedError};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{
    Env, Error, JsBoolean, JsError, JsNumber, JsObject, JsString, JsTypedArray, JsTypedArrayValue,
    JsUnknown, Result, Status, TypedArrayType,
};
use napi_derive::napi;
use std::any::Any;
use std::cell::{Cell, RefCell, RefMut};
use std::convert::Infallible;
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};

/// The standard library's `Result`. `Result` in this file is napi's, `Result<T, napi::Error>`,
/// which every export returns; this is for the helpers whose errors are the addon's own.
type StdResult<T, E> = std::result::Result<T, E>;

/// The code of the error a panic in the core becomes. No input should reach one; if one does,
/// JavaScript sees this code rather than the process aborting.
const PANIC: &str = "napi.panic";

/// The largest whole number a JavaScript number holds exactly: 2^53 - 1.
const MAX_SAFE: u64 = (1 << 53) - 1;

/// The largest size the addon takes, a byte limit or a step's budget, exported so that a caller
/// can clamp to it knowingly: 2^53 - 1 ([`MAX_SAFE`]), which a `usize` holds where the addon is
/// built (64 bits), or the most a `usize` holds where it is less. The WebAssembly binding's is
/// 2^32 - 1. Anything over it is refused, `Infinity` included.
#[napi]
#[expect(
    clippy::cast_precision_loss,
    reason = "the larger is at most 2^53 - 1, a whole number an f64 holds exactly; the other branch is never taken"
)]
pub const MAX_SIZE: f64 = if usize::BITS > 53 {
    MAX_SAFE as f64
} else {
    usize::MAX as f64
};

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is borrowed for this call only: the core reads it where
/// JavaScript holds it, and nothing keeps it.
#[napi]
pub fn hash_object(env: Env, kind: String, data: JsTypedArray) -> Result<JsString> {
    unwound(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;

        let id = read(data, |data| hash(kind, data))?;

        env.create_string_latin1(&id.hex())
    })
}

/// Checks the object `data` of type `kind` as `git fsck --strict` does; throws the first
/// problem. A blob is any bytes. `data` is read where it lies.
#[napi]
pub fn check_object(env: Env, kind: String, data: JsTypedArray) -> Result<()> {
    unwound(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;

        read(data, |data| fsck::check(kind, data))?.map_err(|e| thrown(env, &e))
    })
}

/// The blobs the tree `tree` names `.gitmodules` or `.gitattributes`, in the tree's order: an
/// array of `{ id, kind }`, each id written from the stack and each kind a static name.
#[napi]
pub fn special_files(env: Env, tree: JsTypedArray) -> Result<JsObject> {
    unwound(env, || {
        let list = read(tree, special_list)?.map_err(|e| thrown(env, &e))?;
        let (id, kind) = (key(env, "id")?, key(env, "kind")?);
        let mut files = env.create_empty_array()?;

        for (at, f) in list.into_iter().enumerate() {
            let at = index(env, at)?;
            let mut file = env.create_object()?;

            file.set_property(id, env.create_string_latin1(&f.id.hex())?)?;
            file.set_property(kind, key(env, special_name(f.kind))?)?;
            files.set_element(at, file)?;
        }

        Ok(files)
    })
}

/// Every special file of `tree`, listed before any is made a JavaScript value: setting their
/// properties may run JavaScript, which must not find `tree` still borrowed. The list grows one
/// entry at a time, fallibly; the tree's entries bound it.
fn special_list(tree: &[u8]) -> StdResult<Vec<SpecialFile>, Fault> {
    let mut list = Vec::new();

    for f in fsck::special_files(tree) {
        list.try_reserve(1).map_err(|_| Fault::OutOfMemory)?;
        list.push(f);
    }

    Ok(list)
}

/// Checks `blob` as the special file `kind` (`gitmodules` or `gitattributes`); throws the first
/// problem.
#[napi]
pub fn check_special(env: Env, kind: String, blob: JsTypedArray) -> Result<()> {
    unwound(env, || {
        let kind = special_of(&kind).map_err(|e| thrown(env, &e))?;

        read(blob, |blob| fsck::check_special(kind, blob))?.map_err(|e| thrown(env, &e))
    })
}

/// Whether a filesystem reads `name` as `.git`.
#[napi]
pub fn is_dot_git(env: Env, name: JsTypedArray) -> Result<JsBoolean> {
    unwound(env, || {
        let is = read(name, fsck::is_dot_git)?;

        env.get_boolean(is)
    })
}

/// Runs `call` on the bytes of `array`, a `Uint8Array` (a Node `Buffer` too), where JavaScript
/// holds them: they are only ours until this call returns, and nothing keeps them. Nothing that
/// can run JavaScript may happen in `call` (JavaScript could detach the buffer under the slice),
/// so what it returns is `Send`, which none of napi's `Js` values (`JsObject`, `JsString`, ...) is,
/// each holding V8's raw pointers: `call` runs the core and returns Rust values, and the caller
/// makes JavaScript values of them after. The bound does not catch everything: napi's `Error`
/// is `Send` all the same, so `call` returns no napi `Result`. Read through
/// napi's `JsTypedArray`, which allocates nothing in Rust (its `Uint8Array` allocates an `Arc` for
/// each argument). A typed array of another kind is refused as napi's own glue
/// refuses an argument of the wrong type, with its status (`InvalidArg`) and no `blame`.
///
/// One over a `SharedArrayBuffer` is not refused here: napi-rs 2 cannot tell its buffer from an
/// `ArrayBuffer` (Node 24's `napi_get_arraybuffer_info` reads either), so the loader, `index.js`,
/// refuses it before the addon is called.
fn read<T: Send>(array: JsTypedArray, call: impl FnOnce(&[u8]) -> T) -> Result<T> {
    let wrong = |what| Error::new(Status::InvalidArg, what);
    let JsTypedArrayValue {
        arraybuffer,
        byte_offset,
        length,
        typedarray_type,
        ..
    } = array.into_value()?;

    if typedarray_type != TypedArrayType::Uint8 {
        return Err(wrong("expected a Uint8Array"));
    }

    let buffer = arraybuffer.into_value()?;
    let bytes = byte_offset
        .checked_add(length)
        .and_then(|end| buffer.get(byte_offset..end))
        .ok_or_else(|| wrong("a Uint8Array that ends past its buffer"))?;

    Ok(call(bytes))
}

/// The limits of a read, each a whole number from 0 to 2^53 - 1 that fits the core's field:
/// [`Limits`], field for field.
#[napi(object)]
pub struct PackLimits {
    pub max_pack_bytes: f64,
    pub max_object_bytes: f64,
    pub max_objects: f64,
    pub max_total_bytes: f64,
    pub max_base_bytes: f64,
}

/// A push's pack, read for a store a batch at a time: the core's [`Ingest`], kept between
/// calls.
#[napi(custom_finalize)]
pub struct PackIngest {
    /// Borrowed by each method for its whole length (mutably by all but `charged`), so that a
    /// call JavaScript makes on this reader while one runs finds it taken and throws
    /// [`Fault::Busy`]: napi-rs 2 would otherwise make a second `&mut` of one reader. (Its glue
    /// still forms a `Box` of the reader for an instant on each call, a second one on such a
    /// call: every field is a cell and the box is leaked again at once, untouched.)
    state: RefCell<State>,
    /// What the reader had charged when a call into it last returned: kept here, not only in the
    /// reader, so that a reader thrown away still says what its read cost up to the call that
    /// threw it away. Set only while `state` is borrowed mutably.
    charged: Cell<u64>,
    /// The bytes V8 has been told this object holds: the reader's copy of the pack, while it
    /// has one. Set only while `state` is borrowed mutably.
    told: Cell<i64>,
}

/// Whether a [`PackIngest`] has a reader to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per read, which napi boxes whole; boxing the reader too would add an allocation that aborts when it fails"
)]
enum State {
    Open(Ingest),
    /// A method panicked, or lost a batch it could not make a JavaScript value: the reader is
    /// thrown away, never used again.
    Poisoned,
    /// [`PackIngest::close`] freed the reader.
    Closed,
}

#[napi]
impl PackIngest {
    /// Checks `pack` against `limits` and finds its entries. The core copies the pack; the
    /// buffer JavaScript handed in is not kept. A pack the core refuses is not thrown here: the
    /// first step throws its error, and `charged` says what the first pass had cost by then.
    /// Only a limit the addon cannot take, or a panic, throws from the constructor.
    ///
    /// The limits come first: napi's glue converts the arguments in order, and reading the
    /// limits object may run the caller's getters, which could transfer the pack's buffer. Taken
    /// after them, the pack's address is read when no JavaScript can run before it is copied: a
    /// buffer transferred by then reads as empty.
    #[napi(constructor)]
    pub fn new(env: Env, limits: PackLimits, pack: JsTypedArray) -> Result<Self> {
        unwound(env, || {
            let limits = core_limits(&limits).map_err(|e| thrown(env, &e))?;
            // The core copies the pack before anything else.
            let ingest = read(pack, |pack| Ingest::new(pack, limits))?;
            let this = Self {
                charged: Cell::new(ingest.charged()),
                state: RefCell::new(State::Open(ingest)),
                told: Cell::new(0),
            };

            this.tell(env, &*this.entered(env)?)?;

            Ok(this)
        })
    }

    /// The next batch: its objects cost at most `budget` bytes, unless it is one object.
    #[napi]
    pub fn step(&self, env: Env, budget: f64) -> Result<JsObject> {
        unwound(env, || {
            let budget = whole(budget, "budget")
                .and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name: "budget" }))
                .map_err(|e| thrown(env, &e))?;

            self.call(env, |ingest| {
                let batch = core_step(ingest, budget).map_err(Failed::Core)?;

                js_batch(env, batch).map_err(Failed::Handing)
            })
        })
    }

    /// Answers a need: the base is the object of type `kind` with content `data`, which the core
    /// copies.
    #[napi]
    pub fn give_base(&self, env: Env, kind: String, data: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;
            // Taken before the bytes are, so that a busy reader's error is made with no borrow
            // of them, and held to the end, as in `call`.
            let mut state = self.entered(env)?;
            // The core copies what it keeps; its error is made a JavaScript `Error` after.
            let called = read(data, |data| {
                self.run(&mut state, |ingest| {
                    ingest
                        .give_base(kind, data)
                        .map_err(Failed::<Infallible>::Core)
                })
            })?;

            self.answer(env, &mut state, called)
        })
    }

    /// Answers a need: there is no such object.
    #[napi]
    pub fn no_base(&self, env: Env) -> Result<()> {
        unwound(env, || {
            self.call(env, |ingest| ingest.no_base().map_err(Failed::Core))
        })
    }

    /// The bytes the read has cost so far, as the core's `Limits::max_total_bytes` counts them,
    /// when a call into the reader last returned. A reader thrown away or closed says it too: a
    /// call that panicked is the one whose charges it cannot say. Called while another call on
    /// this reader runs, it throws [`Fault::Busy`]'s code, as every method does.
    #[napi]
    pub fn charged(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let _entered = self
                .state
                .try_borrow()
                .map_err(|_| thrown(env, &Fault::Busy))?;
            let charged = js_number(self.charged.get(), "charged").map_err(|e| thrown(env, &e))?;

            env.create_double(charged)
        })
    }

    /// Frees the reader and its copy of the pack now, rather than when JavaScript collects this
    /// object. Every later call but `charged`, `close` too, throws [`Fault::Closed`]'s code. A
    /// reader thrown away after a panic is closed without complaint: there is nothing left to
    /// free, and a caller closing it in a `finally` must not hide the panic's error.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || {
            let mut state = self.entered(env)?;

            match std::mem::replace(&mut *state, State::Closed) {
                State::Open(_) | State::Poisoned => self.tell(env, &state),
                State::Closed => Err(thrown(env, &Fault::Closed)),
            }
        })
    }

    /// The reader's state, borrowed mutably until what is returned is dropped; [`Fault::Busy`]
    /// thrown if a call on this reader is running.
    fn entered(&self, env: Env) -> Result<RefMut<'_, State>> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(env, &Fault::Busy))
    }

    /// Runs `call` on the kept reader ([`Self::run`]) and makes what it came to a JavaScript
    /// value or `Error`, its error, a panic in it and a reader thrown away or closed alike
    /// ([`Self::answer`]).
    fn call<T>(
        &self,
        env: Env,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<Error>>,
    ) -> Result<T> {
        // Held to the end: JavaScript that runs below (as the batch or an error is made) and
        // calls this reader finds it taken.
        let mut state = self.entered(env)?;
        let called = self.run(&mut state, call);

        self.answer(env, &mut state, called)
    }

    /// Runs `call` on the reader in `state`, this object's, which the caller has borrowed, in
    /// [`guarded`], and keeps what the reader has charged. Makes no JavaScript value of its own,
    /// so it can run while bytes JavaScript handed in are borrowed (`give_base`).
    fn run<T, E>(
        &self,
        state: &mut State,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<E>>,
    ) -> Called<T, E> {
        let mut charged = self.charged.get();
        let called = guarded(state, &mut charged, call);

        self.charged.set(charged);

        called
    }

    /// What a call on the reader in `state` came to, made a JavaScript value or `Error`; then
    /// tells V8 what is held now, since the read may have ended and the core dropped its copy of
    /// the pack.
    fn answer<T, E: Into<Error>>(
        &self,
        env: Env,
        state: &mut State,
        called: Called<T, E>,
    ) -> Result<T> {
        // V8 is told what the reader holds now before the answer's `Error` is made: making one
        // can run JavaScript, and a failure there must not leave V8 charged for a pack the core
        // has freed. An answer V8 cannot be told of is lost with the call's value: thrown away.
        if let Err(e) = self.tell(env, state) {
            *state = State::Poisoned;
            return Err(e);
        }

        match called {
            Called::Returned(Ok(value)) => Ok(value),
            Called::Returned(Err(Failed::Core(e))) => Err(thrown(env, &e)),
            Called::Returned(Err(Failed::Handing(e))) => Err(e.into()),
            Called::Panicked(message) => Err(error(env, PANIC, None, Blame::Host, false, &message)),
            Called::Poisoned => Err(thrown(env, &Fault::Poisoned)),
            Called::Closed => Err(thrown(env, &Fault::Closed)),
        }
    }

    /// Tells V8 how much this object holds now, by `state`, this object's, which the caller has
    /// borrowed (the reader's copy of the pack, or nothing), beside what it was told before.
    fn tell(&self, env: Env, state: &State) -> Result<()> {
        let held = match state {
            State::Open(ingest) => ingest.pack_len(),
            State::Poisoned | State::Closed => 0,
        };
        let bad = || {
            thrown(
                env,
                &Fault::BadNumber {
                    name: "the pack's length",
                },
            )
        };
        let held = i64::try_from(held).map_err(|_| bad())?;
        let change = held.checked_sub(self.told.get()).ok_or_else(bad)?;

        if change != 0 {
            let mut env = env;

            env.adjust_external_memory(change)?;
            self.told.set(held);
        }

        Ok(())
    }
}

impl ObjectFinalize for PackIngest {
    /// Tells V8 the memory it was told of is gone, when it collects a `PackIngest` that was
    /// neither closed nor read to its end.
    fn finalize(self, mut env: Env) -> Result<()> {
        let told = self.told.get();

        if told != 0 {
            let gone = told
                .checked_neg()
                .ok_or_else(|| Error::from_reason("the bytes told cannot be negated"))?;

            env.adjust_external_memory(gone)?;
        }

        Ok(())
    }
}

/// The core's step. The counting build leaves what it allocates out of the count: that is the
/// core's own account (AGENTS.md), and the count is of what the addon and napi's glue add.
#[cfg(feature = "counting")]
fn core_step(ingest: &mut Ingest, budget: usize) -> StdResult<Batch, IngestError> {
    grove_format_alloc_tests::uncounted(|| ingest.step(budget))
}

/// The core's step.
#[cfg(not(feature = "counting"))]
fn core_step(ingest: &mut Ingest, budget: usize) -> StdResult<Batch, IngestError> {
    ingest.step(budget)
}

/// In the counting build only: what Rust allocated and freed on this thread since the last call,
/// and the most it held at once, in bytes (`{ allocated, freed, peak }`), leaving out the core's
/// steps; then it counts again from nothing. The first call, with nothing counted yet, gives
/// zeros. The count is read before anything of this call's own is made, and started again after.
#[cfg(feature = "counting")]
#[napi]
pub fn recount(env: Env) -> Result<JsObject> {
    use grove_format_alloc_tests::{Count, recount, uncounted};

    unwound(env, || {
        let count = recount().unwrap_or(Count {
            allocated: 0,
            freed: 0,
            peak: 0,
        });

        // Made uncounted: the next count is of what JavaScript calls next.
        uncounted(|| {
            let mut out = env.create_object()?;

            for (name, n) in [
                ("allocated", count.allocated),
                ("freed", count.freed),
                ("peak", count.peak),
            ] {
                let n = js_size(n, name).map_err(|e| thrown(env, &e))?;

                out.set_property(key(env, name)?, env.create_double(n)?)?;
            }

            Ok(out)
        })
    })
}

/// How a call on a kept reader failed. Generic over the error only so that the unit tests can
/// compare it with `assert_eq!`: the addon's is napi's `Error`, which has no `PartialEq`.
#[derive(Debug, PartialEq, Eq)]
enum Failed<E> {
    /// The core refused. The read ends with that error, which it returns again: the reader is
    /// kept.
    Core(IngestError),
    /// The core answered, but its answer could not be made a JavaScript value, for the reason
    /// `E`: what the reader handed on is lost, so the reader is thrown away.
    Handing(E),
}

/// What a call on a kept reader came to, before it is a JavaScript value. Generic only so that
/// the unit tests can compare what [`guarded`] returns: the addon's `E` is napi's `Error`, which
/// has no `PartialEq`.
#[derive(Debug, PartialEq, Eq)]
enum Called<T, E> {
    Returned(StdResult<T, Failed<E>>),
    /// The call panicked, with this message; the reader is thrown away.
    Panicked(String),
    /// A call before this one panicked or lost a batch: there is no reader to call.
    Poisoned,
    /// The reader was closed.
    Closed,
}

/// The second catch, inside [`unwound`]'s: the one that throws the reader away. Runs `call` on
/// the reader in `state`, which is taken out for the call. The reader is put back only if the
/// call returns without losing what it handed on: a reader whose call panicked may be half way
/// through a change, and one whose batch was lost would go on past objects nobody stored. Either
/// is dropped, and `state` stays poisoned for good. When the call returns, `charged` is set to
/// what the reader has charged, before the reader can be dropped.
fn guarded<T, E>(
    state: &mut State,
    charged: &mut u64,
    call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<E>>,
) -> Called<T, E> {
    let mut ingest = match std::mem::replace(state, State::Poisoned) {
        State::Open(ingest) => ingest,
        State::Poisoned => return Called::Poisoned,
        State::Closed => {
            *state = State::Closed;
            return Called::Closed;
        }
    };
    // The reader is moved into the closure, not borrowed, and moved back out with the result
    // only if the call returns. A panic drops it as the closure unwinds, so no reader that may
    // be half way through a change is ever reachable again, and `state`, poisoned above, never
    // holds one. Unwind safety is what that gives: after a panic nothing sees the reader again.
    let ran = catch_unwind(AssertUnwindSafe(move || {
        let result = call(&mut ingest);

        (ingest, result)
    }));

    match ran {
        Ok((ingest, result)) => {
            *charged = ingest.charged();

            if !matches!(result, Err(Failed::Handing(_))) {
                *state = State::Open(ingest);
            }

            Called::Returned(result)
        }
        Err(payload) => Called::Panicked(panic_message(payload.as_ref())),
    }
}

/// The core's limits from JavaScript's: each a whole number from 0 to 2^53 - 1, which must also
/// fit its field (a `u32` for the count, a `usize`, 32 bits on wasm32, for the byte limits).
fn core_limits(limits: &PackLimits) -> StdResult<Limits, Fault> {
    let size = |n: f64, name| {
        whole(n, name).and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name }))
    };

    Ok(Limits {
        max_pack_bytes: size(limits.max_pack_bytes, "maxPackBytes")?,
        max_object_bytes: size(limits.max_object_bytes, "maxObjectBytes")?,
        max_objects: whole(limits.max_objects, "maxObjects")
            .and_then(|n| u32::try_from(n).map_err(|_| Fault::BadNumber { name: "maxObjects" }))?,
        max_total_bytes: whole(limits.max_total_bytes, "maxTotalBytes")?,
        max_base_bytes: size(limits.max_base_bytes, "maxBaseBytes")?,
    })
}

/// `n` as a `u64` if it is a whole number from 0 to 2^53 - 1: not NaN, an infinity, negative or
/// fractional.
fn whole(n: f64, name: &'static str) -> StdResult<u64, Fault> {
    #[expect(
        clippy::cast_precision_loss,
        reason = "2^53 - 1 is a whole number an f64 holds exactly"
    )]
    let max = MAX_SAFE as f64;

    if n.is_finite() && n >= 0.0 && n <= max && n.fract() == 0.0 {
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "checked just above: a whole number from 0 to 2^53 - 1, which a u64 holds"
        )]
        Ok(n as u64)
    } else {
        Err(Fault::BadNumber { name })
    }
}

/// `n` as a JavaScript number, if it is one exactly.
fn js_number(n: u64, name: &'static str) -> StdResult<f64, Fault> {
    if n <= MAX_SAFE {
        #[expect(
            clippy::cast_precision_loss,
            reason = "checked just above: at most 2^53 - 1, which an f64 holds exactly"
        )]
        Ok(n as f64)
    } else {
        Err(Fault::BadNumber { name })
    }
}

/// A size as a JavaScript number. The core's sizes are at most its limits, which came from
/// JavaScript numbers; past 2^53 - 1 is refused all the same.
fn js_size(n: usize, name: &'static str) -> StdResult<f64, Fault> {
    u64::try_from(n)
        .map_err(|_| Fault::BadNumber { name })
        .and_then(|n| js_number(n, name))
}

/// A batch as JavaScript sees it, `{ objects, next }`, made here rather than by napi's glue, so
/// that a failure to make it is the step's to handle. It is built property by property: napi's
/// `#[napi(object)]` would allocate a C string in Rust for every field of every object. Each id
/// and type name is written from the stack ([`Told`]), and every byte vector is moved into an
/// `ArrayBuffer`, not copied.
fn js_batch(env: Env, batch: Batch) -> Result<JsObject> {
    let keys = Keys::new(env)?;
    let mut next = env.create_object()?;

    match batch.next {
        Next::More => next.set_property(key(env, "more")?, env.get_boolean(true)?)?,
        Next::NeedBase(id) => {
            next.set_property(key(env, "need")?, env.create_string_latin1(&id.hex())?)?;
        }
        Next::Done(count) => next.set_property(key(env, "done")?, env.create_uint32(count)?)?,
    }

    let mut objects = env.create_empty_array()?;

    for (at, o) in batch.objects.into_iter().enumerate() {
        objects.set_element(index(env, at)?, js_ingested(env, &keys, o)?)?;
    }

    let mut out = env.create_object()?;

    out.set_property(key(env, "objects")?, objects)?;
    out.set_property(key(env, "next")?, next)?;

    Ok(out)
}

/// `at` as an index of a JavaScript array, which counts its elements in 32 bits.
fn index(env: Env, at: usize) -> Result<u32> {
    u32::try_from(at).map_err(|_| thrown(env, &Fault::BadNumber { name: "an index" }))
}

/// `name` as a JavaScript string: a property's key or a static name, made by V8 from the
/// static bytes.
fn key(env: Env, name: &'static str) -> Result<JsString> {
    env.create_string_latin1(name.as_bytes())
}

/// The keys of an object's properties, made once a batch.
struct Keys {
    id: JsString,
    kind: JsString,
    size: JsString,
    body: JsString,
    whole: JsString,
    delta: JsString,
    data: JsString,
    base: JsString,
}

impl Keys {
    fn new(env: Env) -> Result<Self> {
        Ok(Self {
            id: key(env, "id")?,
            kind: key(env, "kind")?,
            size: key(env, "size")?,
            body: key(env, "body")?,
            whole: key(env, "whole")?,
            delta: key(env, "delta")?,
            data: key(env, "data")?,
            base: key(env, "base")?,
        })
    }
}

/// What JavaScript is told of an object beside its bytes, with nothing on the heap: its id and
/// its delta's base in hex on the stack, its type's static name, and its sizes as JavaScript
/// numbers.
#[derive(Debug, PartialEq)]
struct Told {
    id: [u8; 40],
    kind: &'static str,
    size: f64,
    whole: bool,
    /// The delta it arrived as, if one is kept: its base's id and the delta's size.
    delta: Option<([u8; 40], f64)>,
}

fn told(o: &Ingested) -> StdResult<Told, Fault> {
    let delta = match o.arrival.kept() {
        Some(d) => Some((d.base.hex(), js_size(d.size, "size")?)),
        None => None,
    };

    Ok(Told {
        id: o.id.hex(),
        kind: o.content.kind().name(),
        size: js_size(o.size, "size")?,
        whole: matches!(o.arrival, Arrival::Whole),
        delta,
    })
}

/// One object as a store keeps it, `{ id, kind, size, body, whole, delta?, data? }`: [`Ingested`],
/// translated, its bytes moved.
fn js_ingested(env: Env, keys: &Keys, o: Ingested) -> Result<JsObject> {
    let told = told(&o).map_err(|e| thrown(env, &e))?;
    let mut out = env.create_object()?;

    out.set_property(keys.id, env.create_string_latin1(&told.id)?)?;
    out.set_property(keys.kind, key(env, told.kind)?)?;
    out.set_property(keys.size, env.create_double(told.size)?)?;
    out.set_property(keys.body, bytes(env, o.z)?)?;
    out.set_property(keys.whole, env.get_boolean(told.whole)?)?;

    if let (Arrival::Delta(d), Some((base, size))) = (o.arrival, told.delta) {
        let mut delta = env.create_object()?;

        delta.set_property(keys.base, env.create_string_latin1(&base)?)?;
        delta.set_property(keys.size, env.create_double(size)?)?;
        delta.set_property(keys.body, bytes(env, d.z)?)?;
        out.set_property(keys.delta, delta)?;
    }

    match o.content {
        Content::Blob => {}
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            out.set_property(keys.data, bytes(env, data)?)?;
        }
    }

    Ok(out)
}

/// `data` moved into a JavaScript `Uint8Array`, which frees it when collected. napi keeps the
/// vector's length and capacity for that in a box of its own, 16 bytes.
fn bytes(env: Env, data: Vec<u8>) -> Result<JsTypedArray> {
    let len = data.len();

    env.create_arraybuffer_with_data(data)?
        .into_raw()
        .into_typedarray(TypedArrayType::Uint8, len, 0)
}

/// The object type named `name`. The store passes it, never the pusher, so an unknown one is
/// the host's fault ([`Fault::BadKind`]), as an unknown special file is; the core's own refusal
/// of a type (`object.bad_type`) is of the input's bytes.
fn kind_of(name: &str) -> StdResult<ObjectType, Fault> {
    ObjectType::try_from(name.as_bytes()).map_err(|_| Fault::BadKind)
}

/// The special file named `name`.
fn special_of(name: &str) -> StdResult<Special, Fault> {
    match name {
        "gitmodules" => Ok(Special::Gitmodules),
        "gitattributes" => Ok(Special::Gitattributes),
        _ => Err(Fault::BadSpecial),
    }
}

fn special_name(kind: Special) -> &'static str {
    match kind {
        Special::Gitmodules => "gitmodules",
        Special::Gitattributes => "gitattributes",
    }
}

/// What the addon itself refuses: a value JavaScript gave that has no core value, a reader
/// thrown away or closed, and memory the host could not give. None is a limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    /// A number that is not a whole number from 0 to 2^53 - 1, or more than its field holds.
    BadNumber { name: &'static str },
    /// An object type's name other than `blob`, `tree`, `commit` and `tag`.
    BadKind,
    /// A special file's name other than `gitmodules` and `gitattributes`.
    BadSpecial,
    /// A `PackIngest` whose method panicked before, or lost a batch it could not hand on.
    Poisoned,
    /// A `PackIngest` that was closed.
    Closed,
    /// A `PackIngest` called while a call on it was still running, from JavaScript that call ran.
    Busy,
    /// No memory for the list of a tree's special files.
    OutOfMemory,
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadNumber { name } => write!(
                f,
                "{name} must be a whole number from 0 to 2^53 - 1 that its field holds"
            ),
            Self::BadKind => write!(f, "an object's type is blob, tree, commit or tag"),
            Self::BadSpecial => write!(f, "a special file is gitmodules or gitattributes"),
            Self::Poisoned => write!(
                f,
                "this PackIngest panicked or lost a batch before, and was thrown away"
            ),
            Self::Closed => write!(f, "this PackIngest was closed"),
            Self::Busy => write!(
                f,
                "this PackIngest was called while a call on it was still running"
            ),
            Self::OutOfMemory => write!(f, "no memory to list a tree's special files"),
        }
    }
}

impl std::error::Error for Fault {}

impl CodedError for Fault {
    fn code(&self) -> &'static str {
        match self {
            Self::BadNumber { .. } => "napi.bad_number",
            Self::BadKind => "napi.bad_kind",
            Self::BadSpecial => "napi.bad_special",
            Self::Poisoned => "napi.poisoned",
            Self::Closed => "napi.closed",
            Self::Busy => "napi.busy",
            Self::OutOfMemory => "napi.out_of_memory",
        }
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        false
    }

    // A value the store should not have passed (a number, a type's or a special file's name), a
    // reader it should not call, or memory it could not give: its own.
    fn blame(&self) -> Blame {
        match self {
            Self::BadNumber { .. }
            | Self::BadKind
            | Self::BadSpecial
            | Self::Poisoned
            | Self::Closed
            | Self::Busy
            | Self::OutOfMemory => Blame::Host,
        }
    }
}

/// The first catch. Runs `f`, all of an export after napi's glue has converted its arguments,
/// and turns a panic in it into an `Error` whose code is [`PANIC`] and whose message is the
/// panic's, so that a panic never unwinds into Node.
///
/// Unwind safety: what `f` touches is the export's own arguments, dropped with it, and for a
/// method of [`PackIngest`] its state, whose reader [`guarded`] takes out for each call into the
/// core; a panic around that leaves the state as it was between calls.
fn unwound<T>(env: Env, f: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|payload| {
        let message = panic_message(payload.as_ref());
        // Making it can panic as the first did: in a debug build, napi-rs's `debug_assert` that
        // `napi_create_error` succeeded fails when a setter on `Object.prototype` for `code`
        // throws. Then the status `PendingException` alone, which napi's glue throws nothing for
        // (any other status it would make an Error of, with a `code`, and panic outside any
        // catch), so the setter's exception, which V8 holds, is what JavaScript gets.
        let made = catch_unwind(AssertUnwindSafe(|| {
            error(env, PANIC, None, Blame::Host, false, &message)
        }));

        Err(made.unwrap_or_else(|_| Error::new(Status::PendingException, message)))
    })
}

/// What a panic said.
fn panic_message(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| String::from(*s))
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| String::from("a panic with no message"))
}

/// The JavaScript `Error` a core error becomes. Every export sends its errors through here.
fn thrown<E: CodedError>(env: Env, e: &E) -> Error {
    error(
        env,
        e.code(),
        e.cause_code(),
        e.blame(),
        e.is_limit(),
        &e.to_string(),
    )
}

/// An `Error` with `code`, `causeCode` (when there is one), `blame`, `isLimit` and `message`,
/// which the generated glue throws as it is. If even making it fails, that failure is returned
/// instead: napi then throws an `Error` whose code is napi's status.
fn error(
    env: Env,
    code: &str,
    cause: Option<&str>,
    blame: Blame,
    limit: bool,
    message: &str,
) -> Error {
    let made = (|| {
        let plain = JsError::from(Error::new(String::from(code), message));
        let mut object = plain.into_unknown(env).coerce_to_object()?;

        if let Some(cause) = cause {
            object.set_named_property("causeCode", env.create_string(cause)?)?;
        }

        object.set_named_property("blame", env.create_string(blame.name())?)?;
        object.set_named_property("isLimit", env.get_boolean(limit)?)?;

        Ok::<JsUnknown, Error>(object.into_unknown())
    })();

    match made {
        // An Error made from a JavaScript value holds that value, and the glue throws it as it is.
        Ok(object) => Error::from(object),
        Err(e) => e,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;

    fn open() -> State {
        State::Open(Ingest::new(
            b"",
            Limits {
                max_pack_bytes: 0,
                max_object_bytes: 0,
                max_objects: 0,
                max_total_bytes: 0,
                max_base_bytes: 0,
            },
        ))
    }

    #[test]
    fn a_reader_whose_call_panicked_is_thrown_away_and_every_later_call_is_poisoned() {
        let mut state = open();
        let mut charged = 0;
        let returned: Called<u64, ()> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));
        let panicked: Called<(), ()> = guarded(&mut state, &mut charged, |_| panic!("on purpose"));
        let after: Called<u64, ()> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));

        assert_eq!(returned, Called::Returned(Ok(0)));
        assert_eq!(panicked, Called::Panicked(String::from("on purpose")));
        assert_eq!(after, Called::Poisoned);
        assert!(matches!(state, State::Poisoned));
    }

    #[test]
    fn a_reader_whose_answer_could_not_be_handed_on_is_thrown_away_and_a_refusal_keeps_it() {
        let mut state = open();
        let mut charged = 0;
        let refused: Called<(), &str> = guarded(&mut state, &mut charged, |ingest| {
            ingest.no_base().map_err(Failed::Core)
        });
        let kept: Called<u64, &str> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));
        let lost: Called<(), &str> = guarded(&mut state, &mut charged, |_| {
            Err(Failed::Handing("no room"))
        });
        let after: Called<u64, &str> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));

        assert!(matches!(refused, Called::Returned(Err(Failed::Core(_)))));
        assert_eq!(kept, Called::Returned(Ok(0)));
        assert_eq!(lost, Called::Returned(Err(Failed::Handing("no room"))));
        assert_eq!(after, Called::Poisoned);
    }

    #[test]
    fn what_a_reader_charged_is_kept_when_its_batch_is_lost_and_up_to_a_call_that_panicked() {
        use grove_format::object::hash;
        use grove_format::pack::{Entry, Writer};

        // A pack of one blob, "x\n".
        let z = grove_format::zlib::deflate(b"x\n").unwrap();
        let (mut writer, header) = Writer::new(1, false);
        let entry = Entry::Whole {
            id: hash(ObjectType::Blob, b"x\n"),
            kind: ObjectType::Blob,
            size: 2,
            z: &z,
        };
        let pack = [
            &header[..],
            &writer.entry(&entry).unwrap().parts().concat(),
            &writer.finish().unwrap(),
        ]
        .concat();
        let wide = Limits {
            max_pack_bytes: usize::MAX,
            max_object_bytes: usize::MAX,
            max_objects: u32::MAX,
            max_total_bytes: u64::MAX,
            max_base_bytes: usize::MAX,
        };
        let mut seen = Vec::new();

        for lose in [
            |_: &mut Ingest| -> StdResult<(), Failed<&str>> { Err(Failed::Handing("no room")) },
            |_: &mut Ingest| -> StdResult<(), Failed<&str>> { panic!("on purpose") },
        ] {
            let mut state = State::Open(Ingest::new(&pack, wide));
            let mut charged = 0;
            let first: Called<(), &str> = guarded(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, State::Poisoned)));

            // Reopened, the first call reads the blob and the second loses or panics.
            state = State::Open(Ingest::new(&pack, wide));
            charged = 0;

            let read: Called<(), &str> = guarded(&mut state, &mut charged, |ingest| {
                ingest.step(1 << 20).map(drop).map_err(Failed::Core)
            });
            let second: Called<(), &str> = guarded(&mut state, &mut charged, lose);

            seen.push((charged, matches!(state, State::Poisoned)));
            assert_eq!(read, Called::Returned(Ok(())));

            for lost in [first, second] {
                assert!(matches!(
                    lost,
                    Called::Returned(Err(Failed::Handing("no room"))) | Called::Panicked(_)
                ));
            }
        }

        // The first pass charged the blob's 2 bytes, and the step nothing more. A call that lost
        // its batch says what the reader had charged when it returned, so even as the first call
        // it keeps the 2; a call that panicked cannot, so what the call before it left is kept,
        // nothing if it was the first.
        assert_eq!(seen, [(2, true), (2, true), (0, true), (2, true)]);
    }

    #[test]
    fn what_javascript_is_told_of_a_batchs_objects_is_made_without_an_allocation() {
        use grove_format::object::hash;
        use grove_format::pack::{Entry, Writer};
        use grove_format::zlib::deflate;
        use grove_format_alloc_tests::counting;

        // 200 blobs, a commit, and a delta that makes "hello, world" of the blob "hello".
        let blobs: Vec<Vec<u8>> = (0..200).map(|i| format!("{i}\n").into_bytes()).collect();
        let commit = b"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nm\n".to_vec();
        let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
        let mut wholes: Vec<(ObjectType, &[u8])> = vec![(ObjectType::Commit, &commit)];

        wholes.extend(blobs.iter().map(|b| (ObjectType::Blob, b.as_slice())));
        wholes.push((ObjectType::Blob, b"hello"));

        let zs: Vec<Vec<u8>> = wholes.iter().map(|(_, d)| deflate(d).unwrap()).collect();
        let delta_z = deflate(&delta).unwrap();
        let mut entries: Vec<Entry<'_>> = wholes
            .iter()
            .zip(&zs)
            .map(|((kind, d), z)| Entry::Whole {
                id: hash(*kind, d),
                kind: *kind,
                size: d.len(),
                z,
            })
            .collect();

        entries.push(Entry::Delta {
            id: hash(ObjectType::Blob, b"hello, world"),
            base: hash(ObjectType::Blob, b"hello"),
            size: delta.len(),
            z: &delta_z,
        });

        let (mut writer, header) = Writer::new(203, false);
        let mut pack = header.to_vec();

        for e in &entries {
            pack.extend(writer.entry(e).unwrap().parts().concat());
        }

        pack.extend(writer.finish().unwrap());

        let wide = Limits {
            max_pack_bytes: usize::MAX,
            max_object_bytes: usize::MAX,
            max_objects: u32::MAX,
            max_total_bytes: u64::MAX,
            max_base_bytes: usize::MAX,
        };
        let batch = Ingest::new(&pack, wide).step(usize::MAX).unwrap();
        let (seen, count) = counting(|| {
            let mut seen = (0, 0, 0);

            for o in &batch.objects {
                let t = told(o).unwrap();

                seen.0 += 1;
                seen.1 += usize::from(t.kind == "commit");
                seen.2 += usize::from(t.delta.is_some());
            }

            seen
        });

        // Every object told, the commit and the delta among them, and not a byte allocated.
        assert_eq!((seen, count.allocated), ((203, 1, 1), 0));
        assert_eq!(
            told(&batch.objects[202]).unwrap(),
            Told {
                id: *b"8c01d89ae06311834ee4b1fab2f0414d35f01102",
                kind: "blob",
                size: 12.0,
                whole: false,
                delta: Some((*b"b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0", 12.0)),
            }
        );
    }

    #[test]
    fn a_trees_special_files_are_all_listed_before_one_is_handed_on_and_no_room_is_out_of_memory() {
        use grove_format::object::ObjectId;
        use grove_format_alloc_tests::refusing;

        // Three special files among other entries, written as a tree's bytes.
        let entries: [(&str, &[u8], u8); 5] = [
            ("100644", b".gitattributes", 1),
            ("100644", b"a", 2),
            ("100644", b".GITMODULES", 3),
            ("40000", b"b", 4),
            ("100644", b"gitmod~1", 5),
        ];
        let mut tree = Vec::new();

        for (mode, name, id) in entries {
            tree.extend([mode.as_bytes(), b" ", name, b"\0", &[id; 20]].concat());
        }

        let file = |id, kind| SpecialFile {
            id: ObjectId([id; 20]),
            kind,
        };

        // The whole list is a value of its own: the borrow of the tree has ended when it returns.
        assert_eq!(
            special_list(&tree),
            Ok(vec![
                file(1, Special::Gitattributes),
                file(3, Special::Gitmodules),
                file(5, Special::Gitmodules),
            ])
        );
        assert_eq!(
            refusing(1, 0, || special_list(&tree)),
            Err(Fault::OutOfMemory)
        );
    }

    #[test]
    fn a_closed_reader_stays_closed() {
        let mut state = State::Closed;
        let mut charged = 0;
        let after: Called<u64, ()> =
            guarded(&mut state, &mut charged, |ingest| Ok(ingest.charged()));

        assert_eq!(after, Called::Closed);
        assert!(matches!(state, State::Closed));
    }

    #[test]
    fn every_fault_of_the_addon_is_the_hosts_and_none_a_limit() {
        let faults = [
            Fault::BadNumber { name: "n" },
            Fault::BadKind,
            Fault::BadSpecial,
            Fault::Poisoned,
            Fault::Closed,
            Fault::Busy,
            Fault::OutOfMemory,
        ];

        for f in faults {
            assert_eq!((f.blame(), f.is_limit()), (Blame::Host, false), "{f}");
        }
    }

    #[test]
    fn a_number_is_taken_only_if_it_is_a_whole_number_from_0_to_2_to_the_53_minus_1() {
        let bad = Err(Fault::BadNumber { name: "n" });

        for n in [f64::NAN, f64::INFINITY, -1.0, 0.5, 9_007_199_254_740_992.0] {
            assert_eq!(whole(n, "n"), bad, "{n}");
        }

        assert_eq!(whole(0.0, "n"), Ok(0));
        assert_eq!(whole(9_007_199_254_740_991.0, "n"), Ok(MAX_SAFE));
        assert_eq!(
            js_number(MAX_SAFE + 1, "n"),
            Err(Fault::BadNumber { name: "n" })
        );
    }
}
