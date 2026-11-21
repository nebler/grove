//! Bytes in and out: JavaScript's read where they lie for one call (`read`), and the core's
//! moved into a JavaScript `Uint8Array` (`bytes`).

use super::StdResult;
use super::errors::Fault;
use napi::{
    Env, Error, JsArrayBufferValue, JsTypedArray, JsTypedArrayValue, Result, Status, TypedArrayType,
};

/// Borrows a Uint8Array from JavaScript for this call. The closure cannot run JavaScript,
/// which could detach its buffer. Use JsTypedArray to avoid an allocation for each argument.
/// The loader excludes SharedArrayBuffer because napi-rs 2 cannot distinguish it here.
pub(crate) fn read<T: Send>(array: JsTypedArray, call: impl FnOnce(&[u8]) -> T) -> Result<T> {
    let view = View::of(array)?;

    Ok(call(view.bytes()?))
}

/// Runs `call` on the bytes of two `Uint8Array`s at once, as [`read`] does one's: both are
/// looked up (which runs no JavaScript) before either is borrowed.
pub(crate) fn read_two<T: Send>(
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
            return Err(wrong("expected a Uint8Array"));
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
            .ok_or_else(|| wrong("a Uint8Array that ends past its buffer"))
    }
}

/// An argument of the wrong type, refused as napi's own glue refuses one.
pub(crate) fn wrong(what: &str) -> Error {
    Error::new(Status::InvalidArg, what)
}

/// `bytes` copied into a vector of their length, which may fail.
pub(crate) fn copied(bytes: &[u8]) -> StdResult<Vec<u8>, Fault> {
    let mut out = Vec::new();

    out.try_reserve_exact(bytes.len())
        .map_err(|_| Fault::OutOfMemory)?;
    out.extend_from_slice(bytes);

    Ok(out)
}

/// `data` moved into a JavaScript `Uint8Array`, which frees it when collected. napi keeps the
/// vector's length and capacity for that in a box of its own, 16 bytes.
pub(crate) fn bytes(env: Env, data: Vec<u8>) -> Result<JsTypedArray> {
    let len = data.len();

    env.create_arraybuffer_with_data(data)?
        .into_raw()
        .into_typedarray(TypedArrayType::Uint8, len, 0)
}
