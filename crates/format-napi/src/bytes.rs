//! Bytes in and out: JavaScript's read where they lie for one call (`read`), and the core's
//! moved into a JavaScript `Uint8Array` (`bytes`).

use super::StdResult;
use super::errors::Fault;
use napi::{
    Env, Error, JsArrayBufferValue, JsTypedArray, JsTypedArrayValue, Result, Status, TypedArrayType,
};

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
pub(crate) fn with_borrowed_bytes<T: Send>(
    array: JsTypedArray,
    call: impl FnOnce(&[u8]) -> T,
) -> Result<T> {
    let view = View::of(array)?;

    Ok(call(view.bytes()?))
}

/// Runs `call` on the bytes of two `Uint8Array`s at once, as [`with_borrowed_bytes`] does one's: both are
/// looked up (which runs no JavaScript) before either is borrowed.
pub(crate) fn with_two_borrowed_bytes<T: Send>(
    first: JsTypedArray,
    second: JsTypedArray,
    call: impl FnOnce(&[u8], &[u8]) -> T,
) -> Result<T> {
    let (first, second) = (View::of(first)?, View::of(second)?);

    Ok(call(first.bytes()?, second.bytes()?))
}

/// Where a `Uint8Array`'s bytes are: its buffer, and the part of it the array sees.
struct View {
    buffer: JsArrayBufferValue,
    offset: usize,
    length: usize,
}

impl View {
    fn of(array: JsTypedArray) -> Result<Self> {
        let JsTypedArrayValue {
            arraybuffer,
            byte_offset,
            length,
            typedarray_type,
            ..
        } = array.into_value()?;

        if typedarray_type != TypedArrayType::Uint8 {
            return Err(invalid_arg("expected a Uint8Array"));
        }

        Ok(Self {
            buffer: arraybuffer.into_value()?,
            offset: byte_offset,
            length,
        })
    }

    /// The bytes, borrowed from the buffer for as long as this view lives.
    fn bytes(&self) -> Result<&[u8]> {
        self.offset
            .checked_add(self.length)
            .and_then(|end| self.buffer.get(self.offset..end))
            .ok_or_else(|| invalid_arg("a Uint8Array that ends past its buffer"))
    }
}

/// An argument of the wrong type, refused as napi's own glue refuses one.
pub(crate) fn invalid_arg(what: &str) -> Error {
    Error::new(Status::InvalidArg, what)
}

/// `bytes` copied into a vector of their length, which may fail.
pub(crate) fn try_copy_bytes(bytes: &[u8]) -> StdResult<Vec<u8>, Fault> {
    let mut out = Vec::new();

    out.try_reserve_exact(bytes.len())
        .map_err(|_| Fault::OutOfMemory)?;
    out.extend_from_slice(bytes);

    Ok(out)
}

/// `data` moved into a JavaScript `Uint8Array`, which frees it when collected. napi keeps the
/// vector's length and capacity for that in a box of its own, 16 bytes.
pub(crate) fn into_js_uint8_array(env: Env, data: Vec<u8>) -> Result<JsTypedArray> {
    let len = data.len();

    env.create_arraybuffer_with_data(data)?
        .into_raw()
        .into_typedarray(TypedArrayType::Uint8, len, 0)
}
