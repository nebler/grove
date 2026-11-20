//! Values between JavaScript and the core: the largest size the binding takes, the fields,
//! booleans, numbers and names the loader passes, and ids and indexes made JavaScript values.

use super::errors::{
    BOOLEAN_EXPECTED, INVALID_ARG, NUMBER_EXPECTED, STRING_EXPECTED, bad_argument, thrown,
};
use super::{Call, callers};
use crate::{Fault, js_number, kind_of, max_size, special_of};
use grove_format::object::ObjectId;
use js_sys::{Error, Reflect};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// The largest size the binding takes ([`crate::max_size`]), which the loader exports as
/// `MAX_SIZE`: 2^32 - 1.
#[wasm_bindgen(js_name = maxSize)]
pub fn max_size_js() -> Result<f64, JsValue> {
    let _call = Call::enter()?;

    js_number(max_size(), "MAX_SIZE").map_err(|e| thrown(&e))
}

/// The special file a name the loader bounded names, or an `Error` as `checkSpecial`'s.
pub(crate) fn special_named(kind: &JsValue) -> Result<grove_format::fsck::Special, JsValue> {
    kind.as_string()
        .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))
        .and_then(|name| special_of(&name).map_err(|e| thrown(&e)))
}

/// The field `name` of `object`, the loader's object of the values it read, as a number: missing,
/// or of another type, as napi's glue refuses one.
pub(crate) fn field(object: &JsValue, name: &str) -> Result<f64, JsValue> {
    let value = Reflect::get(object, &JsValue::from_str(name)).map_err(callers)?;

    value.as_f64().ok_or_else(|| {
        if value.is_undefined() {
            bad_argument(INVALID_ARG, &format!("{name} is missing"))
        } else {
            bad_argument(NUMBER_EXPECTED, &format!("{name} must be a number"))
        }
    })
}

/// `value` as a boolean, or the error of an argument of the wrong type.
pub(crate) fn boolean(value: &JsValue) -> Result<bool, JsValue> {
    value
        .as_bool()
        .ok_or_else(|| bad_argument(BOOLEAN_EXPECTED, "expected a boolean"))
}

/// `value` as a number, or the error of an argument of the wrong type.
pub(crate) fn number(value: &JsValue) -> Result<f64, JsValue> {
    value
        .as_f64()
        .ok_or_else(|| bad_argument(NUMBER_EXPECTED, "expected a number"))
}

/// The object type named by `value`, a string.
pub(crate) fn kind_named(value: &JsValue) -> Result<grove_format::object::ObjectType, JsValue> {
    let name = value
        .as_string()
        .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))?;

    kind_of(&name).map_err(|e| thrown(&e))
}

/// `id` in hex as a JavaScript string, made from the stack.
pub(crate) fn hex(id: ObjectId) -> Result<JsValue, JsValue> {
    let hex = id.hex();

    std::str::from_utf8(&hex)
        .map(JsValue::from_str)
        .map_err(|_| thrown(&Fault::Invariant("an id's hex is not ASCII")))
}

/// `at` as an index of a JavaScript array, which counts its elements in 32 bits.
pub(crate) fn index(at: usize) -> Result<JsValue, JsValue> {
    u32::try_from(at)
        .map(JsValue::from)
        .map_err(|_| thrown(&Fault::BadNumber { name: "an index" }))
}

/// Sets `key` of `target` to `value` as an assignment does (`Reflect.set`, which runs a setter
/// on the prototype for `key`, as the addon's `napi_set_property` does). A setter that throws
/// makes this its error; a property that cannot be set (a read-only one on the prototype) an
/// `Error` of its own.
pub(crate) fn set(target: &JsValue, key: &JsValue, value: &JsValue) -> Result<(), JsValue> {
    if Reflect::set(target, key, value).map_err(callers)? {
        Ok(())
    } else {
        Err(Error::new("a property of the answer could not be set").into())
    }
}
