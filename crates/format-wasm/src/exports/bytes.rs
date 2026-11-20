//! Bytes in: a byte array the loader made, copied into the module's memory once its length
//! has been checked.

use super::errors::{INVALID_ARG, bad_argument, thrown};
use crate::{Fault, whole};
use js_sys::Uint8Array;
use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::JsValue;

/// `value` as a `Uint8Array`, or the error of an argument of the wrong type. The loader hands the
/// Rust a `Uint8Array` it made over the bytes of one JavaScript passed (a Node `Buffer` too, or one
/// of another realm), `null` for anything else, a typed array of another kind included, as the
/// addon refuses one, and `undefined` for a `Uint8Array` that a resize of its buffer left out of
/// bounds, which the addon refuses in these words.
pub(crate) fn uint8_array(value: &JsValue) -> Result<Uint8Array, JsValue> {
    value.dyn_ref::<Uint8Array>().cloned().ok_or_else(|| {
        let message = if value.is_undefined() {
            "a Uint8Array that ends past its buffer"
        } else {
            "expected a Uint8Array"
        };

        bad_argument(INVALID_ARG, message)
    })
}

/// The length of a byte array, `len`, which the loader read with the engine's own getter, captured
/// when it was imported, and passes as a number. Not read here through the array's `length`, which
/// goes through `%TypedArray%.prototype`'s getter, which code in the process can redefine after the
/// loader was imported: a getter that lied would size the copy wrongly, and the answer with it.
/// js-sys's `copy_to` still reads `length` once, and panics if it is not this, a trap.
pub(crate) fn length(len: f64) -> Result<u64, JsValue> {
    whole(len, "a Uint8Array's length").map_err(|e| thrown(&e))
}

/// `len` as a `usize`, the length of a copy in this module's memory. Bytes of 4 GiB or more have
/// no room there, 4 GiB at most in all, so they are [`Fault::OutOfMemory`] before anything of
/// them is copied, as a copy the allocator cannot give is.
fn within_memory(len: u64) -> Result<usize, JsValue> {
    usize::try_from(len).map_err(|_| thrown(&Fault::OutOfMemory { size: len }))
}

/// The bytes of `value`, a `Uint8Array` of `len` bytes, copied into this module's memory
/// ([`copied`]).
pub(crate) fn bytes(value: &JsValue, len: f64) -> Result<Vec<u8>, JsValue> {
    let array = uint8_array(value)?;
    let len = length(len)?;

    copied(&array, len)
}

/// The bytes of `array`, `len` of them ([`length`]), copied into this module's memory, where alone
/// Rust can read them: a vector of their length, reserved fallibly, so that no room for it is
/// [`Fault::OutOfMemory`] and not a trap.
pub(crate) fn copied(array: &Uint8Array, len: u64) -> Result<Vec<u8>, JsValue> {
    let len = within_memory(len)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len)
        // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
        .map_err(|_| thrown(&Fault::OutOfMemory { size: len as u64 }))?;
    // Within the room just reserved: nothing more is allocated.
    out.resize(len, 0);
    copy_from(array, &mut out);

    Ok(out)
}

/// Copies `array` into `out`, a slice of its length, which the loader read and no JavaScript has
/// run since, so the two agree, unless code in the process redefined `%TypedArray%.prototype`'s
/// `length` getter: `copy_to` reads it and panics if it differs, a trap, so that such a getter
/// gives no wrong answer, and the instance is thrown away. Nothing is copied when there
/// is nothing to copy: `copy_to` calls `Uint8Array.prototype.set`, which throws for a buffer
/// JavaScript detached (whose length is 0), and an exception thrown there would cross this
/// module's frames, which wasm-bindgen does not catch for it, without running their drops.
pub(crate) fn copy_from(array: &Uint8Array, out: &mut [u8]) {
    if !out.is_empty() {
        array.copy_to(out);
    }
}
