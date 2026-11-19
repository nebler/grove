//! `grove-format` as a Node addon. Each export translates JavaScript's values into the core's,
//! calls the core, and translates the answer back: no check, no limit and no decision lives
//! here, so the WebAssembly binding to come behaves the same.
//!
//! An error reaches JavaScript as an `Error` with the core's `code`, `causeCode` when it wraps
//! another error, `isLimit`, and the core's message (its `Display`), all made by [`thrown`]. A
//! panic does not reach Node: each export runs the core inside [`unwound`], and a panic becomes
//! an `Error` whose code is [`PANIC`].

use grove_format::CodedError;
use grove_format::object::{ObjectType, hash};
use napi::bindgen_prelude::Uint8Array;
use napi::{Env, Error, JsError, JsUnknown, Result};
use napi_derive::napi;
use std::panic::{UnwindSafe, catch_unwind};

/// The code of the error a panic in the core becomes. No input should reach one; if one does,
/// JavaScript sees this code rather than the process aborting.
const PANIC: &str = "napi.panic";

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is borrowed for this call only: the core reads it where
/// JavaScript holds it, and nothing keeps it.
#[napi]
pub fn hash_object(env: Env, kind: String, data: Uint8Array) -> Result<String> {
    let kind = ObjectType::try_from(kind.as_bytes()).map_err(|e| thrown(env, &e))?;
    let data: &[u8] = &data;

    unwound(env, || hash(kind, data).to_hex())
}

/// Runs `f`, the core's part of an export, and turns a panic in it into an `Error` whose code is
/// [`PANIC`] and whose message is the panic's, so that a panic never unwinds into Node.
fn unwound<T>(env: Env, f: impl FnOnce() -> T + UnwindSafe) -> Result<T> {
    catch_unwind(f).map_err(|payload| {
        let message = payload
            .downcast_ref::<&str>()
            .map(|s| String::from(*s))
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| String::from("a panic with no message"));

        error(env, PANIC, None, false, &message)
    })
}

/// The JavaScript `Error` a core error becomes. Every export sends its errors through here.
fn thrown<E: CodedError>(env: Env, e: &E) -> Error {
    error(env, e.code(), e.cause_code(), e.is_limit(), &e.to_string())
}

/// An `Error` with `code`, `causeCode` (when there is one), `isLimit` and `message`, which the
/// generated glue throws as it is. If even making it fails, that failure is returned instead:
/// napi then throws an `Error` whose code is napi's status.
fn error(env: Env, code: &str, cause: Option<&str>, limit: bool, message: &str) -> Error {
    let made = (|| {
        let plain = JsError::from(Error::new(String::from(code), message));
        let mut object = plain.into_unknown(env).coerce_to_object()?;

        if let Some(cause) = cause {
            object.set_named_property("causeCode", env.create_string(cause)?)?;
        }

        object.set_named_property("isLimit", env.get_boolean(limit)?)?;

        Ok::<JsUnknown, Error>(object.into_unknown())
    })();

    match made {
        // An Error made from a JavaScript value holds that value, and the glue throws it as it is.
        Ok(object) => Error::from(object),
        Err(e) => e,
    }
}
