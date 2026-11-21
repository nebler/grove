//! Object IDs, legacy commit parents and .git names.

use super::bytes::{bytes, read};
use super::errors::{thrown, unwound};
use super::values::kind_of;
use super::walk::hex_of;
use grove_format::fsck;
use grove_format::object::{hash, parse_commit};
use napi::{Env, JsBoolean, JsString, JsTypedArray, Result};
use napi_derive::napi;

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is borrowed for this call only: the core reads it where
/// JavaScript holds it, and nothing keeps it.
#[napi]
pub fn hash_object(env: Env, kind: String, data: JsTypedArray) -> Result<JsString> {
    unwound(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;

        let id = read(data, |data| hash(kind, data))?;

        env.create_string_latin1(&id.hex())
    })
}

/// The commit's packed parent ids, for rebuilding the index of a legacy store.
#[napi]
pub fn commit_parents(env: Env, data: JsTypedArray) -> Result<JsTypedArray> {
    unwound(env, || {
        let parsed = read(data, |data| parse_commit(data).map(|commit| commit.parents))?;
        let parents = parsed.map_err(|e| thrown(env, &e))?;
        let packed = hex_of(&parents).map_err(|e| thrown(env, &e))?;

        bytes(env, packed)
    })
}

/// Whether a filesystem reads `name` as `.git`.
#[napi]
pub fn is_dot_git(env: Env, name: JsTypedArray) -> Result<JsBoolean> {
    unwound(env, || {
        let is = read(name, fsck::is_dot_git)?;

        env.get_boolean(is)
    })
}
