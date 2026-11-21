use super::StdResult;
use super::errors::{Fault, thrown};
use grove_format::fsck::Special;
use grove_format::object::ObjectType;
use napi::{Env, JsString, Result};
use napi_derive::napi;

pub(crate) const MAX_SAFE: u64 = (1 << 53) - 1;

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

pub(crate) fn size(n: f64, name: &'static str) -> StdResult<usize, Fault> {
    whole(n, name).and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name }))
}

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

pub(crate) fn js_size(n: usize, name: &'static str) -> StdResult<f64, Fault> {
    u64::try_from(n)
        .map_err(|_| Fault::BadNumber { name })
        .and_then(|n| js_number(n, name))
}

pub(crate) fn index(env: Env, at: usize) -> Result<u32> {
    u32::try_from(at).map_err(|_| thrown(env, &Fault::BadNumber { name: "an index" }))
}

pub(crate) fn key(env: Env, name: &'static str) -> Result<JsString> {
    env.create_string_latin1(name.as_bytes())
}

pub(crate) fn kind_of(name: &str) -> StdResult<ObjectType, Fault> {
    ObjectType::try_from(name.as_bytes()).map_err(|_| Fault::BadKind)
}

pub(crate) fn special_of(name: &str) -> StdResult<Special, Fault> {
    match name {
        "gitmodules" => Ok(Special::Gitmodules),
        "gitattributes" => Ok(Special::Gitattributes),
        _ => Err(Fault::BadSpecial),
    }
}
