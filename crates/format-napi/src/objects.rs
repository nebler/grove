//! Object IDs, legacy commit parents, a stored tag's target and .git names.

use super::bytes::{into_js_uint8_array, with_borrowed_bytes};
use super::errors::{thrown, unwound};
use super::values::key;
use super::values::kind_of;
use super::walk::hex_of;
use grove_format::fsck;
use grove_format::object::{TagHead, hash, parse_commit, tag_head};
use napi::{Env, JsBoolean, JsString, JsTypedArray, JsUnknown, Result};
use napi_derive::napi;

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is borrowed for this call only: the core reads it where
/// JavaScript holds it, and nothing keeps it.
#[napi]
pub fn hash_object(env: Env, kind: String, data: JsTypedArray) -> Result<JsString> {
    unwound(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;

        let id = with_borrowed_bytes(data, |data| hash(kind, data))?;

        env.create_string_latin1(&id.hex())
    })
}

/// The commit's packed parent ids, for rebuilding the index of a legacy store.
#[napi]
pub fn commit_parents(env: Env, data: JsTypedArray) -> Result<JsTypedArray> {
    unwound(env, || {
        let parsed =
            with_borrowed_bytes(data, |data| parse_commit(data).map(|commit| commit.parents))?;
        let parents = parsed.map_err(|e| thrown(env, &e))?;
        let packed = hex_of(&parents).map_err(|e| thrown(env, &e))?;

        into_js_uint8_array(env, packed)
    })
}

/// The object the stored tag whose zlib stream is `z` (or starts with `z`, if `cut`) points at,
/// in 40 lowercase hex digits; `null` if it names none; `"more"` if `z` is cut before the tag's
/// first two lines.
#[napi]
pub fn tag_target(env: Env, z: JsTypedArray, cut: bool) -> Result<JsUnknown> {
    unwound(env, || {
        let head = with_borrowed_bytes(z, |z| tag_head(z, cut))?.map_err(|e| thrown(env, &e))?;

        match head {
            TagHead::Target(id) => Ok(env.create_string_latin1(&id.hex())?.into_unknown()),
            TagHead::NoTarget => Ok(env.get_null()?.into_unknown()),
            TagHead::More => Ok(key(env, "more")?.into_unknown()),
        }
    })
}

/// Whether a filesystem reads `name` as `.git`.
#[napi]
pub fn is_dot_git(env: Env, name: JsTypedArray) -> Result<JsBoolean> {
    unwound(env, || {
        let is = with_borrowed_bytes(name, fsck::is_dot_git)?;

        env.get_boolean(is)
    })
}
