use super::bytes::{into_js_uint8_array, with_borrowed_bytes, with_two_borrowed_bytes};
use super::errors::{catching_panics, thrown};
use super::values::key;
use super::values::{kind_of, size};
use super::walk::hex_of;
use grove_format::object::{TagHead, hash, parse_commit, tag_head};
use grove_format::{delta, fsck};
use napi::{Env, JsBoolean, JsString, JsTypedArray, JsUnknown, Result};
use napi_derive::napi;

#[napi]
pub fn hash_object(env: Env, kind: String, data: JsTypedArray) -> Result<JsString> {
    catching_panics(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;

        let id = with_borrowed_bytes(data, |data| hash(kind, data))?;

        env.create_string_latin1(&id.hex())
    })
}

#[napi]
pub fn commit_parents(env: Env, data: JsTypedArray) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let parsed =
            with_borrowed_bytes(data, |data| parse_commit(data).map(|commit| commit.parents))?;
        let parents = parsed.map_err(|e| thrown(env, &e))?;
        let packed = hex_of(&parents).map_err(|e| thrown(env, &e))?;

        into_js_uint8_array(env, packed)
    })
}

#[napi]
pub fn tag_target(
    env: Env,
    compressed_tag: JsTypedArray,
    is_prefix_only: bool,
) -> Result<JsUnknown> {
    catching_panics(env, || {
        let head = with_borrowed_bytes(compressed_tag, |compressed_tag| {
            tag_head(compressed_tag, is_prefix_only)
        })?
        .map_err(|e| thrown(env, &e))?;

        match head {
            TagHead::Target(id) => Ok(env.create_string_latin1(&id.hex())?.into_unknown()),
            TagHead::NoTarget => Ok(env.get_null()?.into_unknown()),
            TagHead::More => Ok(key(env, "more")?.into_unknown()),
        }
    })
}

#[napi]
pub fn is_dot_git(env: Env, name: JsTypedArray) -> Result<JsBoolean> {
    catching_panics(env, || {
        let is = with_borrowed_bytes(name, fsck::is_dot_git)?;

        env.get_boolean(is)
    })
}

#[napi]
pub fn apply_delta(
    env: Env,
    base: JsTypedArray,
    delta: JsTypedArray,
    max_bytes: f64,
) -> Result<JsTypedArray> {
    catching_panics(env, || {
        let max = size(max_bytes, "maxBytes").map_err(|e| thrown(env, &e))?;
        let applied =
            with_two_borrowed_bytes(base, delta, |base, delta| delta::apply(base, delta, max))?
                .map_err(|e| thrown(env, &e))?;

        into_js_uint8_array(env, applied)
    })
}
