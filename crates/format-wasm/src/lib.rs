//! `grove-format` as a WebAssembly module, for the target `wasm32-unknown-unknown`, with the
//! interface of the Node addon (`crates/format-napi`): the same exports, arguments, answers and
//! errors, declared by one `index.d.ts` that both packages hold byte for byte. Each export
//! translates JavaScript's values into the core's, calls the core, and translates the answer
//! back: no check, no limit and no decision lives here. The exports are in [`exports`], built for
//! wasm32 only; this file holds the translation that needs no JavaScript, which `cargo test` runs
//! on the host.
//!
//! WHAT IS COPIED. A module's code reads only its own linear memory, one `ArrayBuffer` that
//! JavaScript sees as `memory.buffer`, so bytes JavaScript holds are copied in before the Rust
//! reads them, and bytes the core makes are copied out. Each export takes its arguments as
//! JavaScript values (`&JsValue`) and does each crossing itself, so the generated glue copies
//! nothing: a pack is copied once, by `Uint8Array::copy_to`, into the reader's own copy, which
//! the core's [`grove_format::pack::Ingest::new_filled`] allocates (fallibly, after checking the
//! pack's length against its limit) before it is filled; a base given is copied once into a
//! vector the core reserves once it has checked what the base's length alone decides
//! ([`grove_format::pack::Ingest::give_base_filled`]); a special file is copied once its length
//! is within what the core reads ([`grove_format::fsck::check_special_len`]); an object to hash
//! or check, a tree and a name are copied once into a vector the call drops when it returns. Every
//! one of those vectors is reserved with `try_reserve_exact`, so a copy the instance has no room
//! for is an error blamed on the host, never a trap. On the way out each byte vector of a batch
//! is copied once into a new `Uint8Array` (JavaScript cannot be handed memory of the module's,
//! as the addon hands it a vector's), and the vector is freed when its object has been made;
//! ids and type names are made JavaScript strings from the stack and static names. So against
//! the addon, which reads JavaScript's bytes where they lie and moves the core's vectors out,
//! this binding makes one more copy of each object hashed or checked, the same one copy of a
//! pack and a base, and one more copy of every byte vector it hands out.
//!
//! THE BYTES ARE THE CALL'S. Since Rust reads only its own copy, JavaScript that runs during a
//! call (a setter on `Object.prototype` that runs as a property of an answer is set) cannot
//! change or detach what the core reads: the addon's rule that nothing running JavaScript happens
//! while bytes JavaScript handed in are borrowed holds here with no care taken. The loader reads
//! the limits (whose getters may run) before it reads the pack, as napi's glue does in the addon,
//! so the two agree when a getter on the limits transfers the pack's buffer: the pack is then
//! empty.
//!
//! SIZES. `usize` is 32 bits. A size the binding takes (`maxPackBytes`, `maxObjectBytes`,
//! `maxBaseBytes`, a step's `budget`) is a whole number from 0 to [`max_size`], 2^32 - 1 here
//! (2^53 - 1 in the addon), exported as `MAX_SIZE` so that a caller can clamp to it knowingly;
//! anything over it, `Infinity` included, is refused ([`Fault::BadNumber`]), never taken as the
//! largest. `maxTotalBytes`, a `u64` in the core, takes up to 2^53 - 1 as in the addon. The bytes
//! themselves are bounded lower: no allocation on wasm32 may be larger than `isize::MAX`, 2^31 - 1
//! bytes, and the module's memory is at most 4 GiB in all. So bytes of 2 GiB or more cannot be
//! copied in and are refused as out of memory, blamed on the host, before the instance grows: by
//! the binding as `wasm.out_of_memory` for an export's bytes (bytes of 4 GiB or more before
//! anything else, since their length does not fit a `usize`, and a pack of 4 GiB or more from the
//! constructor, before the core sees it), and by the core as `pack.out_of_memory` on the first step
//! for a pack under 4 GiB, unless its limit refused it first, as the addon refuses a pack it cannot
//! copy. A pack of 4 GiB or more cannot exist here; one of 2 GiB cannot be read.
//!
//! ERRORS. An error crosses as the addon's do: an `Error` with the core's `code`, `causeCode`
//! when it wraps another error, `blame`, `isLimit`, and the core's message, made by
//! `exports::thrown` from any [`CodedError`]. The binding's own faults ([`Fault`]) keep the
//! addon's meanings and blame, with codes of their own, `wasm.*` rather than `napi.*`: a code
//! names who made the error, and a host that acts on one (the store acts on `pack.*` codes and
//! on `blame` alone) is not told one binding's name by the other. An argument of the wrong type
//! (not a string, a number or a `Uint8Array`, or a limit that is missing) is refused as napi's own
//! glue refuses one in the addon: with napi's status as its code (`InvalidArg`, `StringExpected`
//! or `NumberExpected`, the same in both bindings) and no `blame`, and a message of this binding's
//! own.
//!
//! A PANIC. `wasm32-unknown-unknown` cannot unwind: a panic is a trap (`unreachable`), which
//! JavaScript sees as a `WebAssembly.RuntimeError`, and after a trap the instance's memory may be
//! in any state, half way through a change. So there is no `catch_unwind` here, and the loader
//! (`instance.js`) throws the instance away: the call that trapped throws `wasm.trap`, and as soon
//! as no call into the instance runs (a call that a nested call, from a getter or a setter, trapped
//! under throws `wasm.dead` when it ends) the loader makes a fresh one, which moves wasm-bindgen's
//! instance id on, so that nothing calls into the dead one again, not even the glue's
//! `FinalizationRegistry`. Every object made from the dead instance throws `wasm.dead` from then
//! on, but `charged`, which the loader answers with what the reader said when a call into it last
//! returned: `give_base` and `no_base` return it, and the loader asks after the others. The core
//! has no input that panics; the test build with feature `trapping` has one export, `trap`, that
//! does.
//!
//! CALLS THAT OVERLAP. JavaScript that runs during a method (a setter on `Object.prototype` for a
//! name the batch's objects get, or for an `Error`'s `code`) can call the same reader again.
//! wasm-bindgen 0.2.129 keeps each object in an `Rc` of a `WasmRefCell` and borrows it for each
//! call (`src/rt/mod.rs`): mutably for a method that takes `&mut self`, where a second call would
//! throw wasm-bindgen's own `Error` ("recursive use of an object detected which would lead to
//! unsafe aliasing in rust", no code) through the Rust frames between, without running their
//! drops (`borrow_fail`, when panics do not unwind, as here). So every method takes
//! `&self`, which wasm-bindgen borrows shared and never refuses, and the reader's state is in a
//! `RefCell` each method borrows for its whole length, as in the addon: a call made while one
//! runs on the same reader throws [`Fault::Busy`]'s code and changes nothing.
//!
//! THE JAVASCRIPT IT CALLS. An exception thrown in JavaScript that a Rust frame called crosses
//! that frame without unwinding it: its drops never run (a reader stays borrowed, and answers
//! `wasm.busy` for good), the shadow stack's pointer is not put back, and the slots of the
//! module's table of JavaScript values the call held are never freed (after a few hundred such
//! calls the table cannot grow, and the instance traps in whatever call comes next). The loader
//! cannot tell that exception from an error the binding returned. So no value of a caller's
//! reaches the Rust that could run the caller's code as it is read: the loader (`instance.js`)
//! reads a byte array's name, buffer, offset and length with the engine's own getters, and the
//! five fields of the limits, itself, and hands the Rust a `Uint8Array` it made over those bytes
//! (or `null` for anything else) and an object of those five values alone.
//!
//! What the Rust then reads and calls, each through wasm-bindgen 0.2.129's glue: of a kind, a
//! special file's name and a budget, `typeof`, and a string's characters as the glue copies it
//! in; of the limits, `typeof` and `Reflect.get` of each field, an import that catches what it
//! throws (and on the loader's object nothing runs); of bytes, `instanceof Uint8Array` (inside the
//! glue's `try`), `Reflect.get` of `length` (which catches), and js-sys's `copy_to`, which reads
//! `length` again and calls `Uint8Array.prototype.set` into the module's memory: on the loader's
//! array the two lengths agree, and an empty copy, which would throw for a detached buffer, is
//! never made. To answer, it makes objects, arrays and `Error`s (`new Object()`, `new Array()`,
//! `new Error(message)`), a `Uint8Array` of each byte vector out and strings from the module's
//! memory, and sets each property with `Reflect.set`, which catches: a setter on a prototype
//! runs, and what it throws is returned as the call's error.
//!
//! So a caller's values cannot make any of those throw through the Rust frames. Two things can.
//! Code in the process that redefines a global or a built-in's method or getter that the glue
//! uses at each call: `Object`, `Array`, `Error`, `Uint8Array`, `Uint8Array.prototype.set`,
//! `Function.prototype.call`, `%TypedArray%.prototype`'s `length` getter, `String.prototype`'s
//! `charCodeAt`, `TextEncoder.prototype.encodeInto`, `TextDecoder.prototype.decode` and
//! `DataView.prototype`'s setters. Against it the process's memory stays sound (the module's
//! memory is its own), as the addon keeps it against a redefined prototype, but not the instance,
//! which the loader keeps (`test/globals.test.ts` shows a reader left busy so). And V8 finding no
//! memory for a batch's `Uint8Array` throws a `RangeError` through the frames the same way: the
//! host is out of memory then, and the push fails.
//!
//! MEMORY. A module's linear memory grows and never shrinks. What the core frees goes back to
//! the allocator inside the instance and is used again, but the instance keeps the high-water
//! mark for good: after one pack, its copy and the batches made of it, the instance holds that
//! much memory until it is thrown away. Measured with a release build (`test/memory.test.ts` holds
//! it to the 32 MiB case): a new
//! instance holds 1.1 MiB; after one pack of 1, 8 and 32 MiB read to its end, 4.3, 14.4 and 38.4
//! MiB; after 40 packs of 32 MiB one after another, read, refused or closed, still 38.4 MiB. A
//! fresh instance, after a trap, starts again from a new one's. A [`exports::PackIngest`] frees
//! its reader, and with it the copy of the pack, when it is closed or its read ends, as the
//! addon's does. One that JavaScript forgets is freed when V8 collects it (wasm-bindgen's
//! `FinalizationRegistry` frees its Rust value then), but V8 is not told what it holds (there is
//! no `napi_adjust_external_memory` for a module's memory): it sees an object of a few bytes, so
//! forgotten readers' copies wait for a collection that their size does not hasten, and each
//! grows the instance's memory for good: 40 readers of a 32 MiB pack forgotten took it to 354 to
//! 386 MiB, against 33 to 97 MiB with collections forced between them. The store closes its
//! reader on every path.

// On the host, outside the unit tests, the crate is empty: there is nothing to build it for.
#![cfg(any(target_arch = "wasm32", test))]

#[cfg(target_arch = "wasm32")]
pub mod exports;

use grove_format::fsck::Special;
use grove_format::object::ObjectType;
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
    /// An id's hex that is not ASCII: a broken invariant of the core's.
    Invariant(&'static str),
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
            Self::Invariant(what) => write!(f, "broken invariant: {what}"),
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
            Self::OutOfMemory { .. } => "wasm.out_of_memory",
            Self::Invariant(_) => "wasm.invariant",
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
            | Self::Invariant(_) => Blame::Host,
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
            Fault::Invariant("x"),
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
                ("wasm.invariant", Blame::Host, false),
            ]
        );
    }

    #[test]
    fn a_kind_and_a_special_file_are_named_as_the_store_names_them() {
        assert_eq!(kind_of("tree"), Ok(ObjectType::Tree));
        assert_eq!(kind_of("tre"), Err(Fault::BadKind));
        assert_eq!(special_of("gitmodules").map(special_name), Ok("gitmodules"));
        assert_eq!(special_of("gitconfig"), Err(Fault::BadSpecial));
    }
}
