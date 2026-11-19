//! `grove-format` as a Node addon. Each export translates JavaScript's values into the core's,
//! calls the core, and translates the answer back: no check, no limit and no decision lives
//! here, so the WebAssembly binding to come behaves the same.
//!
//! An error reaches JavaScript as an `Error` with the core's `code`, `causeCode` when it wraps
//! another error, `blame` (`input`, `limit` or `host`), `isLimit`, and the core's message (its `Display`), all made by [`thrown`]. A
//! panic does not reach Node: everything an export does once napi's glue has converted its
//! arguments (translating them, calling the core, and making the value JavaScript gets back)
//! runs inside [`unwound`], and a panic becomes an `Error` whose code is [`PANIC`].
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
//! Bytes JavaScript hands in are read where they lie, during the call, and copied by the core
//! where it keeps them (the pack, a base given). No JavaScript runs between napi taking a
//! buffer's address and the copy: the constructor takes its limits, whose getters a caller may
//! write, before the pack. Bytes going out are moved, not copied here: each `Vec` the core
//! returns becomes the memory of a JavaScript `Uint8Array`, which frees it when collected. napi's
//! `Uint8Array::new` first shrinks a vector with room to spare, a copy in an allocation that
//! aborts when memory runs out, so the core hands on every vector with a capacity of its length,
//! having copied it, fallibly, where it had allocated more (a deflated body, an inflated object's
//! spare byte); for those the core's copy is the one copy.

use grove_format::fsck::{self, Special};
use grove_format::object::{ObjectType, hash};
use grove_format::pack::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Limits, Next};
use grove_format::{Blame, CodedError};
use napi::bindgen_prelude::{Array, Either3, ObjectFinalize, Uint8Array};
use napi::{Env, Error, JsBoolean, JsError, JsNumber, JsObject, JsString, JsUnknown, Result};
use napi_derive::napi;
use std::any::Any;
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

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is borrowed for this call only: the core reads it where
/// JavaScript holds it, and nothing keeps it.
#[napi]
pub fn hash_object(env: Env, kind: String, data: Uint8Array) -> Result<JsString> {
    unwound(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;
        // Borrows JavaScript's memory, which is only ours until this call returns.
        let data: &[u8] = &data;

        env.create_string(&hash(kind, data).to_hex())
    })
}

/// Checks the object `data` of type `kind` as `git fsck --strict` does; throws the first
/// problem. A blob is any bytes. `data` is read where it lies.
#[napi]
pub fn check_object(env: Env, kind: String, data: Uint8Array) -> Result<()> {
    unwound(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;
        // Borrows JavaScript's memory, which is only ours until this call returns.
        let data: &[u8] = &data;

        fsck::check(kind, data).map_err(|e| thrown(env, &e))
    })
}

/// A blob a tree names as a special file: its id, and which file.
#[napi(object)]
pub struct SpecialFile {
    pub id: String,
    pub kind: String,
}

/// The blobs the tree `tree` names `.gitmodules` or `.gitattributes`, in the tree's order.
#[napi]
pub fn special_files(env: Env, tree: Uint8Array) -> Result<Array> {
    unwound(env, || {
        // Borrows JavaScript's memory, which is only ours until this call returns.
        let tree: &[u8] = &tree;
        let mut files = env.create_array(0)?;

        for f in fsck::special_files(tree) {
            files.insert(SpecialFile {
                id: f.id.to_hex(),
                kind: String::from(special_name(f.kind)),
            })?;
        }

        Ok(files)
    })
}

/// Checks `blob` as the special file `kind` (`gitmodules` or `gitattributes`); throws the first
/// problem.
#[napi]
pub fn check_special(env: Env, kind: String, blob: Uint8Array) -> Result<()> {
    unwound(env, || {
        let kind = special_of(&kind).map_err(|e| thrown(env, &e))?;
        // Borrows JavaScript's memory, which is only ours until this call returns.
        let blob: &[u8] = &blob;

        fsck::check_special(kind, blob).map_err(|e| thrown(env, &e))
    })
}

/// Whether a filesystem reads `name` as `.git`.
#[napi]
pub fn is_dot_git(env: Env, name: Uint8Array) -> Result<JsBoolean> {
    unwound(env, || {
        // Borrows JavaScript's memory, which is only ours until this call returns.
        let name: &[u8] = &name;

        env.get_boolean(fsck::is_dot_git(name))
    })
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

/// [`Next::More`]: `{ more: true }`.
#[napi(object)]
pub struct More {
    pub more: bool,
}

/// [`Next::NeedBase`]: `{ need: id }`.
#[napi(object)]
pub struct Need {
    pub need: String,
}

/// [`Next::Done`]: `{ done: count }`.
#[napi(object)]
pub struct Done {
    pub done: u32,
}

/// One object as a store keeps it: [`Ingested`], translated; its bytes moved, each vector a
/// capacity of its length, so napi's shrink copies nothing.
#[napi(object, js_name = "Ingested")]
pub struct JsIngested {
    pub id: String,
    pub kind: String,
    pub size: f64,
    pub body: Uint8Array,
    /// Whether it came whole, so that `body` is its entry's stream as it is in the pack.
    pub whole: bool,
    pub delta: Option<JsDelta>,
    pub data: Option<Uint8Array>,
}

/// The delta an object arrived as.
#[napi(object, js_name = "Delta")]
pub struct JsDelta {
    pub base: String,
    pub size: f64,
    pub body: Uint8Array,
}

/// A push's pack, read for a store a batch at a time: the core's [`Ingest`], kept between
/// calls.
#[napi(custom_finalize)]
pub struct PackIngest {
    state: State,
    /// What the reader had charged when a call into it last returned: kept here, not only in the
    /// reader, so that a reader thrown away still says what its read cost up to the call that
    /// threw it away.
    charged: u64,
    /// The bytes V8 has been told this object holds: the reader's copy of the pack, while it
    /// has one.
    told: i64,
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
    pub fn new(env: Env, limits: PackLimits, pack: Uint8Array) -> Result<Self> {
        unwound(env, || {
            let limits = core_limits(&limits).map_err(|e| thrown(env, &e))?;
            // Borrows JavaScript's memory, which is only ours until this call returns; the core
            // copies it before anything else.
            let pack: &[u8] = &pack;
            let ingest = Ingest::new(pack, limits);
            let mut this = Self {
                charged: ingest.charged(),
                state: State::Open(ingest),
                told: 0,
            };

            this.tell(env)?;

            Ok(this)
        })
    }

    /// The next batch: its objects cost at most `budget` bytes, unless it is one object.
    #[napi]
    pub fn step(&mut self, env: Env, budget: f64) -> Result<JsObject> {
        unwound(env, || {
            let budget = whole(budget, "budget")
                .and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name: "budget" }))
                .map_err(|e| thrown(env, &e))?;

            self.call(env, |ingest| {
                let batch = ingest.step(budget).map_err(Failed::Core)?;

                js_batch(env, batch).map_err(Failed::Handing)
            })
        })
    }

    /// Answers a need: the base is the object of type `kind` with content `data`, which the core
    /// copies.
    #[napi]
    pub fn give_base(&mut self, env: Env, kind: String, data: Uint8Array) -> Result<()> {
        unwound(env, || {
            let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;
            // Borrows JavaScript's memory, which is only ours until this call returns; the core
            // copies what it keeps.
            let data: &[u8] = &data;

            self.call(env, |ingest| {
                ingest.give_base(kind, data).map_err(Failed::Core)
            })
        })
    }

    /// Answers a need: there is no such object.
    #[napi]
    pub fn no_base(&mut self, env: Env) -> Result<()> {
        unwound(env, || {
            self.call(env, |ingest| ingest.no_base().map_err(Failed::Core))
        })
    }

    /// The bytes the read has cost so far, as the core's `Limits::max_total_bytes` counts them,
    /// when a call into the reader last returned. A reader thrown away or closed says it too: a
    /// call that panicked is the one whose charges it cannot say.
    #[napi]
    pub fn charged(&mut self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let charged = js_number(self.charged, "charged").map_err(|e| thrown(env, &e))?;

            env.create_double(charged)
        })
    }

    /// Frees the reader and its copy of the pack now, rather than when JavaScript collects this
    /// object. Every later call but `charged`, `close` too, throws [`Fault::Closed`]'s code. A reader thrown
    /// away after a panic is closed without complaint: there is nothing left to free, and a
    /// caller closing it in a `finally` must not hide the panic's error.
    #[napi]
    pub fn close(&mut self, env: Env) -> Result<()> {
        unwound(env, || {
            match std::mem::replace(&mut self.state, State::Closed) {
                State::Open(_) | State::Poisoned => self.tell(env),
                State::Closed => Err(thrown(env, &Fault::Closed)),
            }
        })
    }

    /// Runs `call` on the kept reader, translating its error, a panic in it and a reader thrown
    /// away or closed into JavaScript errors; then tells V8 what is held now, since the read may
    /// have ended and the core dropped its copy of the pack.
    fn call<T>(
        &mut self,
        env: Env,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<Error>>,
    ) -> Result<T> {
        let called = match guarded(&mut self.state, &mut self.charged, call) {
            Called::Returned(Ok(value)) => Ok(value),
            Called::Returned(Err(Failed::Core(e))) => Err(thrown(env, &e)),
            Called::Returned(Err(Failed::Handing(e))) => Err(e),
            Called::Panicked(message) => Err(error(env, PANIC, None, Blame::Host, false, &message)),
            Called::Poisoned => Err(thrown(env, &Fault::Poisoned)),
            Called::Closed => Err(thrown(env, &Fault::Closed)),
        };

        // An answer V8 cannot be told of is lost with the call's value: thrown away.
        if let Err(e) = self.tell(env) {
            self.state = State::Poisoned;
            return Err(e);
        }

        called
    }

    /// Tells V8 how much this object holds now (the reader's copy of the pack, or nothing),
    /// beside what it was told before.
    fn tell(&mut self, env: Env) -> Result<()> {
        let held = match &self.state {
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
        let change = held.checked_sub(self.told).ok_or_else(bad)?;

        if change != 0 {
            let mut env = env;

            env.adjust_external_memory(change)?;
            self.told = held;
        }

        Ok(())
    }
}

impl ObjectFinalize for PackIngest {
    /// Tells V8 the memory it was told of is gone, when it collects a `PackIngest` that was
    /// neither closed nor read to its end.
    fn finalize(self, mut env: Env) -> Result<()> {
        if self.told != 0 {
            let gone = self
                .told
                .checked_neg()
                .ok_or_else(|| Error::from_reason("the bytes told cannot be negated"))?;

            env.adjust_external_memory(gone)?;
        }

        Ok(())
    }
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
/// that a failure to make it is the step's to handle; every byte vector, whose capacity the core
/// made its length, moved into a `Uint8Array`.
fn js_batch(env: Env, batch: Batch) -> Result<JsObject> {
    let next = match batch.next {
        Next::More => Either3::A(More { more: true }),
        Next::NeedBase(id) => Either3::B(Need { need: id.to_hex() }),
        Next::Done(count) => Either3::C(Done { done: count }),
    };
    let mut objects = room_for(batch.objects.len()).map_err(|e| thrown(env, &e))?;

    for o in batch.objects {
        objects.push(js_ingested(o).map_err(|e| thrown(env, &e))?);
    }

    let mut out = env.create_object()?;

    out.set("objects", objects)?;
    out.set("next", next)?;

    Ok(out)
}

/// An empty vector with room for `len` values, reserved fallibly: a batch's objects, as many as
/// its budget allows, a number the pack chooses. Generic only so that the unit tests can call it:
/// dropping a vector of [`JsIngested`] calls Node, which a test binary does not link.
fn room_for<T>(len: usize) -> StdResult<Vec<T>, Fault> {
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| Fault::OutOfMemory {
        // A size past the address space is reported as the largest there is.
        size: len.saturating_mul(size_of::<T>()),
    })?;

    Ok(out)
}

fn js_ingested(o: Ingested) -> StdResult<JsIngested, Fault> {
    let kind = o.content.kind();
    let data = match o.content {
        Content::Blob => None,
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            Some(Uint8Array::new(data))
        }
    };
    let whole = matches!(o.arrival, Arrival::Whole);
    let delta = match o.arrival {
        Arrival::Delta(d) => Some(JsDelta {
            base: d.base.to_hex(),
            size: js_size(d.size, "size")?,
            body: Uint8Array::new(d.z),
        }),
        Arrival::Whole | Arrival::OwnBase => None,
    };

    Ok(JsIngested {
        id: o.id.to_hex(),
        kind: String::from(kind.name()),
        size: js_size(o.size, "size")?,
        body: Uint8Array::new(o.z),
        whole,
        delta,
        data,
    })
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

/// What the addon itself refuses: a value JavaScript gave that has no core value, and a reader
/// thrown away or closed. None is a limit.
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
    /// No memory could be had for `size` bytes of the addon's own.
    OutOfMemory { size: usize },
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
            Self::OutOfMemory { size } => write!(f, "no memory for {size} bytes"),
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
            Self::OutOfMemory { .. } => "napi.out_of_memory",
        }
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        false
    }

    // A value the store should not have passed (a number, a type's or a special file's name), a
    // reader it should not call, or memory the host could not give: its own.
    fn blame(&self) -> Blame {
        match self {
            Self::BadNumber { .. }
            | Self::BadKind
            | Self::BadSpecial
            | Self::Poisoned
            | Self::Closed
            | Self::OutOfMemory { .. } => Blame::Host,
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
        Err(error(
            env,
            PANIC,
            None,
            Blame::Host,
            false,
            &panic_message(payload.as_ref()),
        ))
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
            Fault::OutOfMemory { size: 1 },
        ];

        for f in faults {
            assert_eq!((f.blame(), f.is_limit()), (Blame::Host, false), "{f}");
        }
    }

    // On 32 bits no allocation of 2^55 bytes can even be asked for; the request is refused all
    // the same, as a capacity past the address space.
    #[cfg(target_pointer_width = "64")]
    #[test]
    fn room_for_a_batch_no_allocator_can_hold_is_an_error_of_the_host_not_an_abort() {
        // A value of the size of a `JsIngested`, which a test can drop without Node.
        type Like = [u8; size_of::<JsIngested>()];
        let len = (1usize << 55) / size_of::<Like>();

        assert_eq!(
            room_for::<Like>(len).err(),
            Some(Fault::OutOfMemory {
                size: len * size_of::<Like>()
            })
        );
        assert_eq!(room_for::<Like>(3).map(|v| v.capacity()), Ok(3));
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
