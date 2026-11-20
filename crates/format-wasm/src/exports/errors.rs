//! What the binding throws: every error made a JavaScript `Error` ([`thrown`], [`coded`],
//! [`error`]), and an argument of the wrong type refused as napi's glue refuses one
//! ([`bad_argument`]).

use super::requests::js_spent;
use super::values::set;
use grove_format::pktline::Bound;
use grove_format::{Blame, CodedError};
use js_sys::Error;
use wasm_bindgen::prelude::JsValue;

/// The JavaScript `Error` a core error, or a fault of the binding's, becomes. Every export sends
/// its errors through here, or through [`coded`].
pub(crate) fn thrown<E: CodedError>(e: &E) -> JsValue {
    coded(e, None)
}

/// The JavaScript `Error` a core error becomes, with `spent` (`{ lines, bytes }`) where a reading
/// of a request failed after counting it.
pub(crate) fn coded<E: CodedError>(e: &E, spent: Option<Bound>) -> JsValue {
    error(
        e.code(),
        e.cause_code(),
        Some((e.blame(), e.is_limit())),
        &e.to_string(),
        spent,
    )
}

/// The code of an argument of the wrong type where napi's glue would find it invalid: bytes that
/// are not a `Uint8Array`, a limit that is missing. The three codes are napi's statuses, as napi's
/// glue gives them in the addon, so that both bindings give the same code for each argument.
pub(crate) const INVALID_ARG: &str = "InvalidArg";
/// The code of an argument that is not a string where one is taken: a kind, a special file.
pub(crate) const STRING_EXPECTED: &str = "StringExpected";
/// The code of an argument that is not a number where one is taken: a budget, a limit.
pub(crate) const NUMBER_EXPECTED: &str = "NumberExpected";
/// The code of an argument that is not a boolean where one is taken: `deleting`, `v2`.
pub(crate) const BOOLEAN_EXPECTED: &str = "BooleanExpected";

/// The `Error` of an argument of the wrong type, as napi's glue makes one: `code`, one of the
/// three above, and no `blame` or `isLimit`, so that it is never taken for the pusher's input.
/// The message is this binding's own.
pub(crate) fn bad_argument(code: &str, message: &str) -> JsValue {
    error(code, None, None, message, None)
}

/// An `Error` with `message`, then `code`, `causeCode` (when there is one), `blame` and
/// `isLimit` (when given), and `spent` (when there is one) set in that order, as the addon sets
/// them. A setter on `Object.prototype` that throws as one is set makes its error what is thrown
/// instead.
fn error(
    code: &str,
    cause: Option<&str>,
    blamed: Option<(Blame, bool)>,
    message: &str,
    spent: Option<Bound>,
) -> JsValue {
    let e: JsValue = Error::new(message).into();
    let made = (|| {
        set(&e, &JsValue::from_str("code"), &JsValue::from_str(code))?;

        if let Some(cause) = cause {
            set(
                &e,
                &JsValue::from_str("causeCode"),
                &JsValue::from_str(cause),
            )?;
        }

        if let Some((blame, limit)) = blamed {
            set(
                &e,
                &JsValue::from_str("blame"),
                &JsValue::from_str(blame.name()),
            )?;
            set(
                &e,
                &JsValue::from_str("isLimit"),
                &JsValue::from_bool(limit),
            )?;
        }

        if let Some(spent) = spent {
            set(&e, &JsValue::from_str("spent"), &js_spent(spent)?)?;
        }

        Ok::<(), JsValue>(())
    })();

    match made {
        Ok(()) => e,
        Err(thrown) => thrown,
    }
}
