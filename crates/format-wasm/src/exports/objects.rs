//! An object's id, and the checks of an object, of a special file and of a path's name.

use super::Call;
use super::bytes::{bytes, copied, length, uint8_array};
use super::errors::{STRING_EXPECTED, bad_argument, thrown};
use super::values::{hex, index, kind_named, set};
use crate::{special_name, special_of};
use grove_format::fsck;
use grove_format::object::hash;
use js_sys::{Array, Object};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is copied in for the call and freed when it returns.
#[wasm_bindgen(js_name = hashObject)]
pub fn hash_object(kind: &JsValue, data: &JsValue, len: f64) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let kind = kind_named(kind)?;
    let data = bytes(data, len)?;

    hex(hash(kind, &data))
}

/// Checks the object `data` of type `kind` as `git fsck --strict` does; throws the first
/// problem. A blob is any bytes.
#[wasm_bindgen(js_name = checkObject)]
pub fn check_object(kind: &JsValue, data: &JsValue, len: f64) -> Result<(), JsValue> {
    let _call = Call::enter()?;

    let kind = kind_named(kind)?;
    let data = bytes(data, len)?;

    fsck::check(kind, &data).map_err(|e| thrown(&e))
}

/// The blobs the tree `tree` names `.gitmodules` or `.gitattributes`, in the tree's order: an
/// array of `{ id, kind }`. Made one entry at a time as the core finds them: the tree is this
/// call's own copy, which JavaScript that runs as an entry is set cannot touch, so no list is
/// made first, as the addon must.
#[wasm_bindgen(js_name = specialFiles)]
pub fn special_files(tree: &JsValue, len: f64) -> Result<JsValue, JsValue> {
    let _call = Call::enter()?;

    let tree = bytes(tree, len)?;
    let (id, kind) = (JsValue::from_str("id"), JsValue::from_str("kind"));
    let files = Array::new();

    for (at, f) in fsck::special_files(&tree).enumerate() {
        let file = Object::new();

        set(&file, &id, &hex(f.id)?)?;
        set(&file, &kind, &JsValue::from_str(special_name(f.kind)))?;
        set(&files, &index(at)?, &file)?;
    }

    Ok(files.into())
}

/// Checks `blob` as the special file `kind` (`gitmodules` or `gitattributes`); throws the first
/// problem. One too large to read is refused by its length, as the core refuses it, before it is
/// copied in.
#[wasm_bindgen(js_name = checkSpecial)]
pub fn check_special(kind: &JsValue, blob: &JsValue, len: f64) -> Result<(), JsValue> {
    let _call = Call::enter()?;

    let kind = kind
        .as_string()
        .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))
        .and_then(|name| special_of(&name).map_err(|e| thrown(&e)))?;
    let array = uint8_array(blob)?;
    let len = length(len)?;

    fsck::check_special_len(kind, len).map_err(|e| thrown(&e))?;

    let blob = copied(&array, len)?;

    fsck::check_special(kind, &blob).map_err(|e| thrown(&e))
}

/// Whether a filesystem reads `name` as `.git`.
#[wasm_bindgen(js_name = isDotGit)]
pub fn is_dot_git(name: &JsValue, len: f64) -> Result<bool, JsValue> {
    let _call = Call::enter()?;

    Ok(fsck::is_dot_git(&bytes(name, len)?))
}
