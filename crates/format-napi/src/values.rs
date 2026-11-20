//! Numbers and names between JavaScript and the core: a number JavaScript gives taken only if
//! it is whole and fits, one the core gives made a JavaScript number only if it is exact, and
//! the names of types and special files.

use super::StdResult;
use super::errors::{Fault, thrown};
use grove_format::fsck::Special;
use grove_format::object::ObjectType;
use napi::{Env, JsString, Result};
use napi_derive::napi;

/// The largest whole number a JavaScript number holds exactly: 2^53 - 1.
pub(crate) const MAX_SAFE: u64 = (1 << 53) - 1;

/// The largest size the addon takes, a byte limit or a step's budget, exported so that a caller
/// can clamp to it knowingly: 2^53 - 1 ([`MAX_SAFE`]), which a `usize` holds where the addon is
/// built (64 bits), or the most a `usize` holds where it is less. The WebAssembly binding's is
/// 2^32 - 1. Anything over it is refused, `Infinity` included.
#[napi]
#[expect(
    clippy::cast_precision_loss,
    reason = "the larger is at most 2^53 - 1, a whole number an f64 holds exactly; the other branch is never taken"
)]
pub const MAX_SIZE: f64 = if usize::BITS > 53 {
    MAX_SAFE as f64
} else {
    usize::MAX as f64
};

/// `n` as a size: a whole number from 0 to 2^53 - 1 that a `usize` holds.
pub(crate) fn size(n: f64, name: &'static str) -> StdResult<usize, Fault> {
    whole(n, name).and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name }))
}

/// `n` as a `u64` if it is a whole number from 0 to 2^53 - 1: not NaN, an infinity, negative or
/// fractional.
pub(crate) fn whole(n: f64, name: &'static str) -> StdResult<u64, Fault> {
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
pub(crate) fn js_number(n: u64, name: &'static str) -> StdResult<f64, Fault> {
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
pub(crate) fn js_size(n: usize, name: &'static str) -> StdResult<f64, Fault> {
    u64::try_from(n)
        .map_err(|_| Fault::BadNumber { name })
        .and_then(|n| js_number(n, name))
}

/// `at` as an index of a JavaScript array, which counts its elements in 32 bits.
pub(crate) fn index(env: Env, at: usize) -> Result<u32> {
    u32::try_from(at).map_err(|_| thrown(env, &Fault::BadNumber { name: "an index" }))
}

/// `name` as a JavaScript string: a property's key or a static name, made by V8 from the
/// static bytes.
pub(crate) fn key(env: Env, name: &'static str) -> Result<JsString> {
    env.create_string_latin1(name.as_bytes())
}

/// The object type named `name`. The store passes it, never the pusher, so an unknown one is
/// the host's fault ([`Fault::BadKind`]), as an unknown special file is; the core's own refusal
/// of a type (`object.bad_type`) is of the input's bytes.
pub(crate) fn kind_of(name: &str) -> StdResult<ObjectType, Fault> {
    ObjectType::try_from(name.as_bytes()).map_err(|_| Fault::BadKind)
}

/// The special file named `name`.
pub(crate) fn special_of(name: &str) -> StdResult<Special, Fault> {
    match name {
        "gitmodules" => Ok(Special::Gitmodules),
        "gitattributes" => Ok(Special::Gitattributes),
        _ => Err(Fault::BadSpecial),
    }
}

pub(crate) fn special_name(kind: Special) -> &'static str {
    match kind {
        Special::Gitmodules => "gitmodules",
        Special::Gitattributes => "gitattributes",
    }
}
