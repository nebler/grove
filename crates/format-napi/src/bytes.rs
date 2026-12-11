use super::StdResult;
use super::errors::Fault;
use napi::{
    Env, Error, JsArrayBufferValue, JsTypedArray, JsTypedArrayValue, Result, Status, TypedArrayType,
};

pub(crate) fn with_borrowed_bytes<T: Send>(
    array: JsTypedArray,
    call: impl FnOnce(&[u8]) -> T,
) -> Result<T> {
    let view = View::of(array)?;

    Ok(call(view.bytes()?))
}

pub(crate) fn with_two_borrowed_bytes<T: Send>(
    first: JsTypedArray,
    second: JsTypedArray,
    call: impl FnOnce(&[u8], &[u8]) -> T,
) -> Result<T> {
    let (first, second) = (View::of(first)?, View::of(second)?);

    Ok(call(first.bytes()?, second.bytes()?))
}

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

    fn bytes(&self) -> Result<&[u8]> {
        self.offset
            .checked_add(self.length)
            .and_then(|end| self.buffer.get(self.offset..end))
            .ok_or_else(|| invalid_arg("a Uint8Array that ends past its buffer"))
    }
}

pub(crate) fn invalid_arg(what: &str) -> Error {
    Error::new(Status::InvalidArg, what)
}

pub(crate) fn try_copy_bytes(bytes: &[u8]) -> StdResult<Vec<u8>, Fault> {
    let mut out = Vec::new();

    out.try_reserve_exact(bytes.len())
        .map_err(|_| Fault::OutOfMemory)?;
    out.extend_from_slice(bytes);

    Ok(out)
}

pub(crate) fn into_js_uint8_array(env: Env, data: Vec<u8>) -> Result<JsTypedArray> {
    let len = data.len();
    let mut buffer = env.create_arraybuffer(len)?;
    let copy = buffer.as_mut();

    if copy.len() != len {
        return Err(invalid_arg("an ArrayBuffer of another length than asked"));
    }

    copy.copy_from_slice(&data);

    buffer
        .into_raw()
        .into_typedarray(TypedArrayType::Uint8, len, 0)
}
