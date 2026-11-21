//! An object's id, and the checks of an object, of a special file and of a path's name.

use super::StdResult;
use super::bytes::{bytes, read};
use super::errors::{Fault, thrown, unwound};
use super::values::{index, key, kind_of, special_name, special_of};
use super::walk::hex_of;
use grove_format::fsck::{self, SpecialFile};
use grove_format::object::{hash, parse_commit};
use napi::{Env, JsBoolean, JsObject, JsString, JsTypedArray, Result};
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

/// Checks the object `data` of type `kind` as `git fsck --strict` does; throws the first
/// problem. A blob is any bytes. `data` is read where it lies.
#[napi]
pub fn check_object(env: Env, kind: String, data: JsTypedArray) -> Result<()> {
    unwound(env, || {
        let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;

        read(data, |data| fsck::check(kind, data))?.map_err(|e| thrown(env, &e))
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

/// The blobs the tree `tree` names `.gitmodules` or `.gitattributes`, in the tree's order: an
/// array of `{ id, kind }`, each id written from the stack and each kind a static name.
#[napi]
pub fn special_files(env: Env, tree: JsTypedArray) -> Result<JsObject> {
    unwound(env, || {
        let list = read(tree, special_list)?.map_err(|e| thrown(env, &e))?;
        let (id, kind) = (key(env, "id")?, key(env, "kind")?);
        let mut files = env.create_empty_array()?;

        for (at, f) in list.into_iter().enumerate() {
            let at = index(env, at)?;
            let mut file = env.create_object()?;

            file.set_property(id, env.create_string_latin1(&f.id.hex())?)?;
            file.set_property(kind, key(env, special_name(f.kind))?)?;
            files.set_element(at, file)?;
        }

        Ok(files)
    })
}

/// Every special file of `tree`, listed before any is made a JavaScript value: setting their
/// properties may run JavaScript, which must not find `tree` still borrowed. The list grows one
/// entry at a time, fallibly; the tree's entries bound it.
pub(crate) fn special_list(tree: &[u8]) -> StdResult<Vec<SpecialFile>, Fault> {
    let mut list = Vec::new();

    for f in fsck::special_files(tree) {
        list.try_reserve(1).map_err(|_| Fault::OutOfMemory)?;
        list.push(f);
    }

    Ok(list)
}

/// Checks `blob` as the special file `kind` (`gitmodules` or `gitattributes`); throws the first
/// problem.
#[napi]
pub fn check_special(env: Env, kind: String, blob: JsTypedArray) -> Result<()> {
    unwound(env, || {
        let kind = special_of(&kind).map_err(|e| thrown(env, &e))?;

        read(blob, |blob| fsck::check_special(kind, blob))?.map_err(|e| thrown(env, &e))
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
