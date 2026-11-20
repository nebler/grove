//! `grove-format` as a WebAssembly module, for the target `wasm32-unknown-unknown`, with the
//! interface of the Node addon (`crates/format-napi`): the same exports, arguments, answers and
//! errors, declared by one `index.d.ts` that both packages hold byte for byte. Each export
//! translates JavaScript's values into the core's, calls the core, and translates the answer
//! back: no check, no limit and no decision lives here. The exports are in [`exports`], built for
//! wasm32 only; this file holds the translation that needs no JavaScript, which `cargo test` runs
//! on the host. Each section below says what holds, then how, then the exceptions.
//!
//! WHAT IS COPIED. Every byte JavaScript hands in is copied into the module's memory once, and
//! every byte vector the core hands out is copied out once; nothing larger than a limit allows is
//! copied in.
//!
//! A module's code reads only its own linear memory, so each export does its crossings itself and
//! the glue copies nothing. A pack is copied by `Uint8Array::copy_to` into the reader's own copy,
//! which the core reserves once the pack's length is within its limit
//! ([`grove_format::pack::Ingest::new_filled`]). A base is copied into the vector the core keeps,
//! which it reserves once the base's length alone has passed every check that needs no bytes (asked
//! for, the total, the room: [`grove_format::pack::Ingest::give_base_filled`]). A special file is
//! copied once its length is within what the core reads ([`grove_format::fsck::check_special_len`]),
//! and so is a push check's (`CheckWalk`'s `judge`), which the core takes by its length alone where
//! that refuses it ([`grove_format::walk::Check::special_by_len`]).
//! A request's body is copied only as far as its bound lets the core read it
//! ([`grove_format::pktline::Bound::reach`], which the loader asks first, `bodyReach`): of a
//! push, its commands and no more of the pack after them than the bound's reach, not the whole
//! pack; the core reads that much as it reads the whole body (its tests say so). Data to frame as a pkt-line is copied once its length is within one
//! ([`grove_format::pktline::check_encode_len`]), and data for side-band packets once their size
//! has room (the core's `sideband` of no data). An object to hash or check, a tree, a name, ref
//! names to match and the refs and HEAD to advertise are copied into a vector the call drops. Each
//! vector is reserved with `try_reserve_exact`, so no room is an error blamed on the host, never a
//! trap. Each byte vector of a batch is copied into a new `Uint8Array`, and freed once its object
//! is made; ids and type names are made strings from the stack. A request's answer is made from the
//! core's reading of the call's copy, its names and capabilities each copied into a new
//! `Uint8Array`, with nothing listed first, as the addon must; the refs to advertise and the flags
//! of the refs an ls-refs wants are listed fallibly (`Fault::NoRoom`), as the addon lists them.
//! A walk's targets are refused by their length, when they are no whole number of ids or more than
//! the walk can hold, before they are copied in ([`grove_format::walk::Reach::check_targets`]);
//! a page of refs, the ids asked whether they were reached and a batch of answers, which no limit
//! bounds, are copied into a vector the call drops, and the answers' bodies read from that copy;
//! the ids a step hands out are copied into a new `Uint8Array` (`walk` says how they are packed).
//! A kind, a special file's name and a service's name are copied in by the glue before the Rust
//! reads them, so the loader hands on a string longer than any name the Rust takes as an empty
//! one, which the Rust refuses alike (`test/memory.test.ts`).
//!
//! Against the addon, which reads JavaScript's bytes where they lie and moves the core's vectors
//! out, that is one more copy of each object hashed or checked, the same one copy of a pack and a
//! base, and one more copy of each byte vector handed out.
//!
//! THE BYTES ARE THE CALL'S. JavaScript that runs during a call (a setter on `Object.prototype`, as
//! a property of an answer is set) cannot change or detach what the core reads, since the Rust
//! reads only its own copy. The addon's rule that nothing runs JavaScript while bytes JavaScript
//! handed in are borrowed holds here with no care taken.
//!
//! The loader reads the limits, whose getters may run, before it reads the pack, as napi's glue
//! does in the addon, so the two agree when a getter transfers the pack's buffer: the pack is then
//! empty.
//!
//! SIZES. A size the binding takes (`maxPackBytes`, `maxObjectBytes`, `maxBaseBytes`, a step's
//! `budget`, a request's bound's `lines` and `bytes`, a side-band's `packet`, a walk's `maxBytes`
//! and a walk's step's `maxIds`) is a whole number
//! from 0 to `max_size`, which is 2^32 - 1 here, where `usize` is 32
//! bits (2^53 - 1 in the addon); `maxTotalBytes`, a `u64` in the core, takes up to 2^53 - 1, as in
//! the addon.
//!
//! The largest is exported as `MAX_SIZE`, so that a caller can clamp to it knowingly; anything over
//! it, `Infinity` included, is refused (`Fault::BadNumber`), never taken as the largest.
//!
//! The bytes themselves are bounded lower: no allocation on wasm32 may be larger than `isize::MAX`,
//! 2^31 - 1 bytes, and a module's memory is at most 4 GiB. So bytes of 2 GiB or more that the core
//! does not refuse by their length are refused as out of memory, blamed on the host, before the
//! instance grows: by the binding as `wasm.out_of_memory` for an export's bytes (an object to hash
//! or check, a tree, a name), and by the core as `pack.out_of_memory` on the first step for a pack
//! within its limit. The core takes a pack's, a base's and a special file's length as a `u64` and
//! checks it against its limit before it becomes a `usize`, so bytes of 4 GiB or more over a limit
//! are refused as the addon refuses them: a pack of 4 GiB is `pack.too_large` on the first step in
//! both, since no limit here is that large. A pack of 2 GiB within its limit cannot be read.
//!
//! ERRORS. An error crosses as the addon's do: an `Error` with the core's `code`, `causeCode` when
//! it wraps another error, `blame`, `isLimit`, and the core's message, made by `exports::errors::thrown`
//! from any [`CodedError`].
//!
//! The binding's own faults (`Fault`) keep the addon's meanings and blame, under codes of their
//! own, `wasm.*` rather than `napi.*`: a code names who made the error, and a host acts on `pack.*`
//! codes and on `blame`, never on one binding's name.
//!
//! An argument of the wrong type (not a string, a number, a boolean or a `Uint8Array`, a limit or
//! a bound's field that is missing, a counter that is not a `Float64Array` of two) is refused as
//! napi's own glue refuses one in the addon: napi's status as its code (`InvalidArg`,
//! `StringExpected`, `NumberExpected` or `BooleanExpected`, the same in both bindings), no `blame`,
//! and a message of this binding's own. A counter is refused once the core has run, as the addon
//! refuses it.
//!
//! A reading of a request writes what the core counted into the caller's counter, if it gave one,
//! as soon as the core returns and before any JavaScript value is made, as the addon does: so the
//! caller charges it whatever then throws (a setter on `Object.prototype` as the answer is made).
//! The loader makes a `Float64Array` of two over the caller's after the bound's getters ran, the
//! last of a caller's code before the call, and the Rust writes it by index, which on a typed
//! array runs nothing and cannot throw (`exports::requests::tell`). A refusal says it too, as its `spent`.
//!
//! A PANIC. A trap throws the instance away, and nothing calls into it again.
//!
//! `wasm32-unknown-unknown` cannot unwind: a panic is a trap (`unreachable`), which JavaScript sees
//! as a `WebAssembly.RuntimeError`, after which the instance's memory may be half way through a
//! change. So there is no `catch_unwind` here. The loader (`instance.js`) makes the call that
//! trapped throw `wasm.trap`, and as soon as no call into the instance runs it makes a fresh one,
//! which moves wasm-bindgen's instance id on, so that not even the glue's `FinalizationRegistry`
//! calls into the dead one. A call that a nested call (from a getter or a setter) trapped under
//! throws `wasm.dead` when it ends.
//!
//! A trap is told from a `WebAssembly.RuntimeError` that a caller's setter or getter threw, which
//! is that call's error as in the addon: every export counts itself in a static as it runs, and
//! marks in another the count at which it took a caller's error to return it, clearing the mark as
//! it is entered (`exports::CALLER_ERROR_AT`). The loader reads the mark in the module's memory
//! (where `callerErrorMark` says it lies) when a call throws a `RuntimeError`: at the loader's own
//! count of the calls running, the error is the caller's; otherwise, a trap. Between taking a
//! caller's error and returning it a call allocates nothing, so nothing traps there.
//!
//! An export called while such a call still runs throws `wasm.dead` too, saying that it waits for
//! that call. Every object made from the dead instance throws `wasm.dead` from then on, whatever it
//! is given, but `charged`, which the loader answers with what the reader said when a call into it
//! last returned (`give_base` and `no_base` return it; the loader asks after the others). The core
//! has no input that panics; the test build with feature `trapping` has one export, `trap`, that
//! does.
//!
//! CALLS THAT OVERLAP. A call made on a reader while a call on it runs (from JavaScript the first
//! ran: a setter on `Object.prototype` for a name a batch's objects get, or for an `Error`'s
//! `code`) throws `Fault::Busy`'s code and changes nothing, as in the addon.
//!
//! wasm-bindgen 0.2.129 keeps each object in an `Rc` of a `WasmRefCell` and borrows it for each
//! call (`src/rt/mod.rs`): mutably for a method that takes `&mut self`, where a second call would
//! throw wasm-bindgen's own `Error` ("recursive use of an object detected which would lead to
//! unsafe aliasing in rust", no code) through the Rust frames between, without running their drops
//! (`borrow_fail`). So every method takes `&self`, which wasm-bindgen borrows shared and never
//! refuses, and the reader's state is in a `RefCell` each method borrows for its whole length.
//!
//! THE JAVASCRIPT IT CALLS. No value of a caller's can make JavaScript throw through the Rust's
//! frames. An exception that crosses a frame does not unwind it: its drops never run (a reader
//! stays borrowed, and answers `wasm.busy` for good), the shadow stack's pointer is not put back,
//! and the slots of the module's table of JavaScript values the call held are never freed, until
//! after a few hundred such calls the instance traps in whatever call comes next. The loader cannot
//! tell that exception from an error the binding returned.
//!
//! So the loader reads what a caller could redefine itself: a byte array's name, buffer, offset and
//! length with the engine's own getters, the limits' five fields and a bound's two. It hands the
//! Rust a `Uint8Array` it made over those bytes (or `null` for anything else, and `undefined` for
//! one that a resize of its buffer left out of bounds, both refused), an object of those fields'
//! values alone, and a reading's counter as a `Float64Array` it made (above). The Rust then reads a
//! kind, a special file's name, a service's name, a budget and the other numbers and booleans by
//! `typeof` and the glue's copy of a string; the limits and a bound by `Reflect.get`, an import
//! that catches; a counter by `instanceof Float64Array` (inside the glue's `try`); bytes by
//! `instanceof Uint8Array` (inside the glue's `try`), the length the loader read and passes beside
//! them as a number, by which the copy is sized, and js-sys's `copy_to`, which reads `length`
//! through `%TypedArray%.prototype`'s getter, panics if it is not the size of the copy, and calls
//! `Uint8Array.prototype.set` into the module's memory: on the loader's array the two lengths
//! agree, and an empty copy, which would throw for a detached buffer, is never made. A `length`
//! getter that code in the process redefined after the loader was imported is read once, by
//! `copy_to`: if it lies, the panic is a trap and the instance is thrown away, never a copy of the
//! wrong size and a wrong answer (`test/globals.test.ts`). It answers with `new Object()`, `new
//! Array()`, `new Error(message)`, a `Uint8Array` of each byte vector and strings from its memory,
//! and sets each property with `Reflect.set`, which catches: a setter on a prototype runs, and what
//! it throws is the call's error.
//!
//! Two things still throw through the frames. Code in the process that redefines, after the loader
//! is imported, any global or built-in that the glue wasm-bindgen writes
//! (`pkg/grove_format_wasm.js`, which `scripts/build-wasm.sh` makes) uses as a call runs: its
//! constructors, methods and getters, and `Symbol.hasInstance` (an own one on `Uint8Array` makes
//! every call with bytes `InvalidArg`).
//! The process's memory stays sound, as the addon keeps it against a redefined prototype, but not
//! the instance, which the loader keeps (`test/globals.test.ts` shows a reader left busy so). Nor
//! does it hold the answers against them: a call may throw or trap, and where the glue makes the
//! answer with one (a string from the module's memory by `TextDecoder.prototype.decode`), give
//! whatever that built-in gives (`test/globals.test.ts`); the addon makes its values with napi and
//! is unaffected. The one the binding does hold against is `%TypedArray%.prototype`'s `length`
//! getter, which sizes the copy of bytes (above). And V8 finding no memory for a batch's
//! `Uint8Array`, which throws a `RangeError`: the host is out of memory then.
//!
//! MEMORY. A module's linear memory grows and never shrinks: what the core frees is used again,
//! but the instance keeps its high-water mark until it is thrown away.
//!
//! Measured with a release build and a debug one alike (`test/memory.test.ts` holds the 32 MiB
//! case, and that a refused base takes nothing): a new instance holds 1.1 MiB; after one pack of 1,
//! 8 and 32 MiB read to its end, 4.3, 14.4 and 38.4 MiB; after 40 packs of 32 MiB one after
//! another, read, refused or closed, still 38.4 MiB. A fresh instance, after a trap, starts again
//! from a new one's.
//!
//! A [`exports::pack::PackIngest`] frees its reader, and with it the copy of the pack, when it is closed
//! or its read ends, as the addon's does. One that JavaScript forgets is freed when V8 collects it
//! (wasm-bindgen's `FinalizationRegistry`), but V8 is not told what it holds (there is no
//! `napi_adjust_external_memory` for a module's memory), so forgotten readers' copies wait for a
//! collection their size does not hasten, and grow the instance's memory for good: 40 readers of a
//! 32 MiB pack forgotten took it to 354 to 386 MiB, against 33 to 97 MiB with collections forced
//! between them. The store closes its reader on every path.

// On the host, outside the unit tests, the crate is empty: there is nothing to build it for.
#![cfg(any(target_arch = "wasm32", test))]

mod check;
#[cfg(target_arch = "wasm32")]
pub mod exports;
mod select;
mod walk;

use grove_format::fsck::Special;
use grove_format::object::{ObjectId, ObjectType};
use grove_format::pktline::{self, PktError};
use grove_format::request::{self, AdvertisedRef, BodyError, Head, Service, V2};
use grove_format::{Blame, CodedError};
use std::fmt;

/// The largest whole number a JavaScript number holds exactly: 2^53 - 1.
const MAX_SAFE: u64 = (1 << 53) - 1;

/// The largest size the binding takes: the most a `usize` holds, 2^32 - 1 on wasm32, or 2^53 - 1
/// where a `usize` holds more (the host, for the tests).
fn max_size() -> u64 {
    u64::try_from(usize::MAX).map_or(MAX_SAFE, |max| max.min(MAX_SAFE))
}

/// `n` as a `u64` if it is a whole number from 0 to 2^53 - 1: not NaN, an infinity, negative or
/// fractional.
fn whole(n: f64, name: &'static str) -> Result<u64, Fault> {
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

/// `n` as a size: a whole number from 0 to [`max_size`].
fn size(n: f64, name: &'static str) -> Result<usize, Fault> {
    whole(n, name).and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name }))
}

/// `n` as a JavaScript number, if it is one exactly.
fn js_number(n: u64, name: &'static str) -> Result<f64, Fault> {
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

/// A size as a JavaScript number.
fn js_size(n: usize, name: &'static str) -> Result<f64, Fault> {
    u64::try_from(n)
        .map_err(|_| Fault::BadNumber { name })
        .and_then(|n| js_number(n, name))
}

/// The object type named `name`. The store passes it, never the pusher, so an unknown one is
/// the host's fault ([`Fault::BadKind`]), as in the addon.
fn kind_of(name: &str) -> Result<ObjectType, Fault> {
    ObjectType::try_from(name.as_bytes()).map_err(|_| Fault::BadKind)
}

/// The special file named `name`.
fn special_of(name: &str) -> Result<Special, Fault> {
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

/// What bounds the reading of a request's body, from the two numbers the loader read of
/// JavaScript's `{ lines, bytes }`: each a size ([`size`]), as the addon's are.
fn bound_of(lines: f64, bytes: f64) -> Result<pktline::Bound, Fault> {
    Ok(pktline::Bound {
        lines: size(lines, "lines")?,
        bytes: size(bytes, "bytes")?,
    })
}

/// The service named `name`.
fn service_of(name: &str) -> Result<Service, Fault> {
    match name {
        "git-upload-pack" => Ok(Service::UploadPack),
        "git-receive-pack" => Ok(Service::ReceivePack),
        _ => Err(Fault::BadService),
    }
}

/// `n` as a side-band's band: a whole number that a byte holds.
fn band_of(n: f64) -> Result<u8, Fault> {
    whole(n, "band").and_then(|n| u8::try_from(n).map_err(|_| Fault::BadNumber { name: "band" }))
}

/// Why a request's reading, or what is made of it, failed: the core's errors and the binding's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure {
    Body(BodyError),
    Pkt(PktError),
    Binding(Fault),
}

impl From<Fault> for Failure {
    fn from(fault: Fault) -> Self {
        Self::Binding(fault)
    }
}

/// The id in 40 hex digits at the start of `packed`, `None` for git's zero id, and what follows,
/// as the addon reads it.
fn packed_id(packed: &[u8]) -> Result<(Option<ObjectId>, &[u8]), Fault> {
    let (hex, rest) = packed.split_at_checked(40).ok_or(Fault::BadRefs)?;
    let id = ObjectId::from_hex(hex).ok_or(Fault::BadRefs)?;

    Ok(((id != ObjectId::ZERO).then_some(id), rest))
}

/// The core's advertisement of `refs` and `head`, packed as the loaders say (the addon's
/// `index.js`, above its `advertisement`), unpacked as the addon unpacks them: the list of refs
/// borrows their names from `refs`, and grows a ref at a time, fallibly.
fn advertised(service: Service, v2: bool, head: &[u8], refs: &[u8]) -> Result<Vec<u8>, Failure> {
    let (id, target) = packed_id(head)?;
    let mut list = Vec::new();
    let mut rest = refs;

    while !rest.is_empty() {
        let (id, after) = packed_id(rest)?;
        let (peeled, after) = packed_id(after)?;
        let nul = after.iter().position(|&c| c == 0).ok_or(Fault::BadRefs)?;
        let (name, tail) = after.split_at_checked(nul).ok_or(Fault::BadRefs)?;

        list.try_reserve(1).map_err(|_| Fault::NoRoom {
            what: "the list of refs to advertise",
        })?;
        list.push(AdvertisedRef {
            name,
            id: id.ok_or(Fault::BadRefs)?,
            peeled,
        });
        rest = tail.get(1..).ok_or(Fault::BadRefs)?;
    }

    request::advertisement(service, &list, Head { target, id }, v2).map_err(Failure::Pkt)
}

/// For each name of `names` (each followed by a NUL), whether the ls-refs `body` asks for it, as
/// the core's `Prefixes` decides: 1 or 0, a byte each, as the addon answers. The reading is not
/// charged again, so what it counted is not said.
fn wanted(body: &[u8], names: &[u8], bound: pktline::Bound) -> Result<Vec<u8>, Failure> {
    let read = request::read_v2(body, bound).map_err(|r| Failure::Body(r.error))?;
    let V2::LsRefs(ls) = read.request else {
        return Err(Fault::NotLsRefs.into());
    };
    let Some(all) = names.strip_suffix(b"\0") else {
        return if names.is_empty() {
            Ok(Vec::new())
        } else {
            Err(Fault::BadNames.into())
        };
    };
    let mut flags = Vec::new();

    flags
        .try_reserve_exact(names.iter().filter(|&&c| c == 0).count())
        .map_err(|_| Fault::NoRoom {
            what: "a flag for each ref name",
        })?;

    for name in all.split(|&c| c == 0) {
        flags.push(u8::from(ls.prefixes.matches(name)));
    }

    Ok(flags)
}

/// What the binding itself refuses: the addon's faults, under codes of this binding's. None is a
/// limit, and each is the host's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    /// A number that is not a whole number from 0 to 2^53 - 1, or more than its field holds.
    BadNumber { name: &'static str },
    /// An object type's name other than `blob`, `tree`, `commit` and `tag`.
    BadKind,
    /// A special file's name other than `gitmodules` and `gitattributes`.
    BadSpecial,
    /// A `PackIngest` that lost a batch it could not hand on.
    Poisoned,
    /// A `PackIngest` that was closed.
    Closed,
    /// A `PackIngest` called while a call on it was still running, from JavaScript that call ran.
    Busy,
    /// No room in the instance's memory for a copy of the bytes JavaScript handed in: `size`
    /// bytes, which may be 4 GiB or more, past what a `usize` holds here.
    OutOfMemory { size: u64 },
    /// No room in the instance's memory for `what` the binding lists beside the core: the refs
    /// to advertise, the flags of the refs an ls-refs wants (the addon's `out_of_memory` for
    /// what it copies or lists).
    NoRoom { what: &'static str },
    /// A service's name other than `git-upload-pack` and `git-receive-pack`.
    BadService,
    /// Refs or HEAD to advertise not packed as the loaders pack them.
    BadRefs,
    /// Ref names to match that do not each end with a NUL.
    BadNames,
    /// Refs asked of a request that is not an ls-refs.
    NotLsRefs,
    /// An id's hex that is not ASCII: a broken invariant of the core's.
    Invariant(&'static str),
    /// A `ReachWalk` that lost the ids a step handed out.
    WalkPoisoned,
    /// A `ReachWalk` that was closed.
    WalkClosed,
    /// A `ReachWalk` called while a call on it was still running, from JavaScript that call ran.
    WalkBusy,
    /// Ids for a walk that are not 40 lowercase hex digits each, one after another.
    BadIds,
    /// A walk's answers not packed as `index.d.ts` says.
    BadAnswers,
    /// A walk's scope other than `history` and `everything`.
    BadScope,
    /// Stored objects to mark not packed as `index.d.ts` says.
    BadStored,
    /// A `CheckWalk` that lost the ids a step handed out.
    CheckPoisoned,
    /// A `CheckWalk` that was closed.
    CheckClosed,
    /// A `CheckWalk` called while a call on it was still running, from JavaScript that call ran.
    CheckBusy,
    /// A kept verdict's text that is not UTF-8.
    BadText,
    /// A `SelectWalk` that a plan could not be made of, and which was thrown away.
    SelectPoisoned,
    /// A `SelectWalk` that was closed, or that a plan was made of.
    SelectClosed,
    /// A `SelectWalk` called while a call on it was still running, from JavaScript that call ran.
    SelectBusy,
    /// A `PlanWalk` that was closed.
    PlanClosed,
    /// A `PlanWalk` called while a call on it was still running, from JavaScript that call ran.
    PlanBusy,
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
                "this PackIngest lost a batch before, and was thrown away"
            ),
            Self::Closed => write!(f, "this PackIngest was closed"),
            Self::Busy => write!(
                f,
                "this PackIngest was called while a call on it was still running"
            ),
            Self::OutOfMemory { size } => write!(
                f,
                "no room in the WebAssembly instance for a copy of {size} bytes"
            ),
            Self::NoRoom { what } => write!(f, "no room in the WebAssembly instance for {what}"),
            Self::BadService => write!(f, "a service is git-upload-pack or git-receive-pack"),
            Self::BadRefs => write!(f, "refs to advertise are packed as index.d.ts says"),
            Self::BadNames => write!(f, "ref names to match each end with a NUL"),
            Self::NotLsRefs => write!(f, "only an ls-refs asks for refs"),
            Self::Invariant(what) => write!(f, "broken invariant: {what}"),
            Self::WalkPoisoned => write!(
                f,
                "this ReachWalk lost the ids it handed out before, and was thrown away"
            ),
            Self::WalkClosed => write!(f, "this ReachWalk was closed"),
            Self::WalkBusy => write!(
                f,
                "this ReachWalk was called while a call on it was still running"
            ),
            Self::BadIds => write!(f, "ids are 40 lowercase hex digits each, one after another"),
            Self::BadAnswers => write!(f, "a walk's answers are packed as index.d.ts says"),
            Self::BadScope => write!(f, "a walk's scope is history or everything"),
            Self::BadStored => write!(f, "stored objects to mark are packed as index.d.ts says"),
            Self::CheckPoisoned => write!(
                f,
                "this CheckWalk lost the ids it handed out before, and was thrown away"
            ),
            Self::CheckClosed => write!(f, "this CheckWalk was closed"),
            Self::CheckBusy => write!(
                f,
                "this CheckWalk was called while a call on it was still running"
            ),
            Self::BadText => write!(f, "a kept verdict's text is UTF-8"),
            Self::SelectPoisoned => write!(
                f,
                "this SelectWalk panicked, or a plan could not be made of it, and was thrown away"
            ),
            Self::SelectClosed => write!(f, "this SelectWalk was closed, or a plan was made of it"),
            Self::SelectBusy => write!(
                f,
                "this SelectWalk was called while a call on it was still running"
            ),
            Self::PlanClosed => write!(f, "this PlanWalk was closed"),
            Self::PlanBusy => write!(
                f,
                "this PlanWalk was called while a call on it was still running"
            ),
        }
    }
}

impl std::error::Error for Fault {}

impl CodedError for Fault {
    fn code(&self) -> &'static str {
        match self {
            Self::BadNumber { .. } => "wasm.bad_number",
            Self::BadKind => "wasm.bad_kind",
            Self::BadSpecial => "wasm.bad_special",
            Self::Poisoned => "wasm.poisoned",
            Self::Closed => "wasm.closed",
            Self::Busy => "wasm.busy",
            Self::OutOfMemory { .. } | Self::NoRoom { .. } => "wasm.out_of_memory",
            Self::BadService => "wasm.bad_service",
            Self::BadRefs => "wasm.bad_refs",
            Self::BadNames => "wasm.bad_names",
            Self::NotLsRefs => "wasm.not_ls_refs",
            Self::Invariant(_) => "wasm.invariant",
            Self::WalkPoisoned => "wasm.poisoned",
            Self::WalkClosed => "wasm.closed",
            Self::WalkBusy => "wasm.busy",
            Self::BadIds => "wasm.bad_ids",
            Self::BadAnswers => "wasm.bad_answers",
            Self::BadScope => "wasm.bad_scope",
            Self::BadStored => "wasm.bad_stored",
            Self::CheckPoisoned => "wasm.poisoned",
            Self::CheckClosed => "wasm.closed",
            Self::CheckBusy => "wasm.busy",
            Self::BadText => "wasm.bad_text",
            Self::SelectPoisoned => "wasm.poisoned",
            Self::SelectClosed | Self::PlanClosed => "wasm.closed",
            Self::SelectBusy | Self::PlanBusy => "wasm.busy",
        }
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        false
    }

    // As the addon's: a value the store should not have passed, a reader it should not call, or
    // memory it could not give.
    fn blame(&self) -> Blame {
        match self {
            Self::BadNumber { .. }
            | Self::BadKind
            | Self::BadSpecial
            | Self::Poisoned
            | Self::Closed
            | Self::Busy
            | Self::OutOfMemory { .. }
            | Self::NoRoom { .. }
            | Self::BadService
            | Self::BadRefs
            | Self::BadNames
            | Self::NotLsRefs
            | Self::Invariant(_)
            | Self::WalkPoisoned
            | Self::WalkClosed
            | Self::WalkBusy
            | Self::BadIds
            | Self::BadAnswers
            | Self::BadScope
            | Self::BadStored
            | Self::CheckPoisoned
            | Self::CheckClosed
            | Self::CheckBusy
            | Self::BadText
            | Self::SelectPoisoned
            | Self::SelectClosed
            | Self::SelectBusy
            | Self::PlanClosed
            | Self::PlanBusy => Blame::Host,
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;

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
        assert_eq!(js_size(12, "n"), Ok(12.0));
    }

    // On the host a `usize` holds 2^53 - 1, so the size the binding takes is the addon's; on
    // wasm32 the JavaScript suite checks 2^32 - 1 (`test/sizes.test.ts`).
    #[test]
    fn a_size_is_a_whole_number_a_usize_holds_up_to_2_to_the_53_minus_1() {
        assert_eq!(max_size(), MAX_SAFE);
        assert_eq!(
            size(9_007_199_254_740_991.0, "n"),
            Ok(usize::try_from(MAX_SAFE).unwrap())
        );
        assert_eq!(
            size(f64::INFINITY, "n"),
            Err(Fault::BadNumber { name: "n" })
        );
    }

    #[test]
    fn every_fault_of_the_binding_is_the_hosts_and_none_a_limit_and_each_code_is_the_bindings() {
        let faults = [
            Fault::BadNumber { name: "n" },
            Fault::BadKind,
            Fault::BadSpecial,
            Fault::Poisoned,
            Fault::Closed,
            Fault::Busy,
            Fault::OutOfMemory { size: 1 },
            Fault::NoRoom { what: "x" },
            Fault::BadService,
            Fault::BadRefs,
            Fault::BadNames,
            Fault::NotLsRefs,
            Fault::Invariant("x"),
            Fault::WalkPoisoned,
            Fault::WalkClosed,
            Fault::WalkBusy,
            Fault::BadIds,
            Fault::BadAnswers,
            Fault::BadScope,
            Fault::BadStored,
            Fault::CheckPoisoned,
            Fault::CheckClosed,
            Fault::CheckBusy,
            Fault::BadText,
            Fault::SelectPoisoned,
            Fault::SelectClosed,
            Fault::SelectBusy,
            Fault::PlanClosed,
            Fault::PlanBusy,
        ];
        let seen: Vec<_> = faults
            .iter()
            .map(|f| (f.code(), f.blame(), f.is_limit()))
            .collect();

        assert_eq!(
            seen,
            [
                ("wasm.bad_number", Blame::Host, false),
                ("wasm.bad_kind", Blame::Host, false),
                ("wasm.bad_special", Blame::Host, false),
                ("wasm.poisoned", Blame::Host, false),
                ("wasm.closed", Blame::Host, false),
                ("wasm.busy", Blame::Host, false),
                ("wasm.out_of_memory", Blame::Host, false),
                ("wasm.out_of_memory", Blame::Host, false),
                ("wasm.bad_service", Blame::Host, false),
                ("wasm.bad_refs", Blame::Host, false),
                ("wasm.bad_names", Blame::Host, false),
                ("wasm.not_ls_refs", Blame::Host, false),
                ("wasm.invariant", Blame::Host, false),
                ("wasm.poisoned", Blame::Host, false),
                ("wasm.closed", Blame::Host, false),
                ("wasm.busy", Blame::Host, false),
                ("wasm.bad_ids", Blame::Host, false),
                ("wasm.bad_answers", Blame::Host, false),
                ("wasm.bad_scope", Blame::Host, false),
                ("wasm.bad_stored", Blame::Host, false),
                ("wasm.poisoned", Blame::Host, false),
                ("wasm.closed", Blame::Host, false),
                ("wasm.busy", Blame::Host, false),
                ("wasm.bad_text", Blame::Host, false),
                ("wasm.poisoned", Blame::Host, false),
                ("wasm.closed", Blame::Host, false),
                ("wasm.busy", Blame::Host, false),
                ("wasm.closed", Blame::Host, false),
                ("wasm.busy", Blame::Host, false),
            ]
        );
    }

    #[test]
    fn a_bound_a_service_and_a_band_are_read_as_the_addon_reads_them() {
        assert_eq!(
            bound_of(3.0, 40.0),
            Ok(pktline::Bound {
                lines: 3,
                bytes: 40
            })
        );
        assert_eq!(bound_of(1.5, 40.0), Err(Fault::BadNumber { name: "lines" }));
        assert_eq!(
            bound_of(1.0, f64::INFINITY),
            Err(Fault::BadNumber { name: "bytes" })
        );
        assert_eq!(service_of("git-receive-pack"), Ok(Service::ReceivePack));
        assert_eq!(service_of("git-upload-archive"), Err(Fault::BadService));
        assert_eq!(band_of(255.0), Ok(255));
        assert_eq!(band_of(256.0), Err(Fault::BadNumber { name: "band" }));
    }

    #[test]
    fn refs_to_advertise_are_unpacked_as_the_loaders_pack_them_and_refused_otherwise() {
        let (a, zero) = ("a".repeat(40), "0".repeat(40));
        let head = format!("{a}refs/heads/main");
        let refs = format!("{a}{zero}refs/heads/main\0{a}{a}refs/tags/v1\0");
        let ok = advertised(Service::UploadPack, false, head.as_bytes(), refs.as_bytes());
        let written = String::from_utf8(ok.unwrap()).unwrap();
        let bad = |head: &str, refs: &str| {
            advertised(Service::UploadPack, false, head.as_bytes(), refs.as_bytes())
        };
        let refused = Err(Failure::Binding(Fault::BadRefs));

        assert!(
            written.contains(&format!("{a} refs/tags/v1^{{}}\n")),
            "{written}"
        );
        assert_eq!(bad("abc", ""), refused);
        assert_eq!(bad(&head, "refs/heads/main\0"), refused);
        assert_eq!(bad(&head, &format!("{a}{zero}refs/heads/main")), refused);
        assert_eq!(
            bad(&head, &format!("{zero}{zero}refs/heads/main\0")),
            refused
        );
        assert_eq!(bad(&head, &format!("{}{zero}x\0", "A".repeat(40))), refused);
    }

    #[test]
    fn the_refs_an_ls_refs_wants_are_a_flag_a_name_and_only_an_ls_refs_wants_any() {
        let any = pktline::Bound {
            lines: 100,
            bytes: 1000,
        };
        let line = |s: &str| pktline::encode(s.as_bytes()).unwrap();
        let ls = [
            line("command=ls-refs\n"),
            pktline::DELIM.to_vec(),
            line("ref-prefix refs/heads/\n"),
            pktline::FLUSH.to_vec(),
        ]
        .concat();
        let fetch = [line("command=fetch\n"), pktline::FLUSH.to_vec()].concat();

        assert_eq!(
            wanted(&ls, b"refs/heads/a\0HEAD\0\0", any),
            Ok(vec![1, 0, 0])
        );
        assert_eq!(wanted(&ls, b"", any), Ok(vec![]));
        assert_eq!(
            wanted(&ls, b"HEAD", any),
            Err(Failure::Binding(Fault::BadNames))
        );
        assert_eq!(
            wanted(&fetch, b"HEAD\0", any),
            Err(Failure::Binding(Fault::NotLsRefs))
        );
        assert!(matches!(
            wanted(b"00zz", b"", any),
            Err(Failure::Body(BodyError::Pkt(PktError::BadLength { at: 0 })))
        ));
    }

    #[test]
    fn a_kind_and_a_special_file_are_named_as_the_store_names_them() {
        assert_eq!(kind_of("tree"), Ok(ObjectType::Tree));
        assert_eq!(kind_of("tre"), Err(Fault::BadKind));
        assert_eq!(special_of("gitmodules").map(special_name), Ok("gitmodules"));
        assert_eq!(special_of("gitconfig"), Err(Fault::BadSpecial));
    }
}
