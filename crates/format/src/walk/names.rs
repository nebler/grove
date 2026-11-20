//! What an object names, and the type each name implies, as git's walk over objects
//! (`list-objects.c`, `revision.c`) reads them: a commit its tree and its parents, a tag the
//! object it says with the type it says, a tree each entry, a directory as a tree and a file
//! or a link as a blob. A submodule's entry names a commit of another repository, so nothing
//! here; git's tree walker reads every mode that is no file, link or directory as one.

use super::{Budget, Read, Scope, WalkError};
use crate::object::{self, ObjectId, ObjectType};

/// An id an object names, and the type the naming implies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Name {
    pub(super) id: ObjectId,
    pub(super) kind: ObjectType,
}

/// Puts into `out`, in the order the object holds them, the names of the object `id` of type
/// `read` with content `body` that a walk over `scope` follows: in [`Scope::History`] only a
/// commit's parents and a tag's object, in [`Scope::Everything`] all of them. `out` is grown
/// through `budget`.
pub(super) fn names(
    id: ObjectId,
    read: Read,
    body: &[u8],
    scope: Scope,
    out: &mut Vec<Name>,
    budget: &mut Budget,
) -> Result<(), WalkError> {
    out.clear();

    match read {
        Read::Commit => commit(id, body, scope, out, budget),
        Read::Tag => {
            let tag = object::parse_tag(body).ok_or(WalkError::BadTag { id })?;

            budget.reserve(out, 1)?;
            out.push(Name {
                id: tag.object,
                kind: tag.kind,
            });

            Ok(())
        }
        Read::Tree => match scope {
            Scope::History => Ok(()),
            Scope::Everything => tree(id, body, out, budget),
        },
    }
}

fn commit(
    id: ObjectId,
    body: &[u8],
    scope: Scope,
    out: &mut Vec<Name>,
    budget: &mut Budget,
) -> Result<(), WalkError> {
    let commit = object::parse_commit(body).map_err(|error| WalkError::BadCommit { id, error })?;

    let names = commit
        .parents
        .len()
        .checked_add(1)
        .ok_or(WalkError::Invariant("more parents than memory"))?;

    budget.reserve(out, names)?;

    match scope {
        Scope::History => {}
        Scope::Everything => {
            // `parse_commit` leaves the zero id where there is no tree line, which git refuses
            // ("bogus commit object"): a walk over everything would miss the commit's files.
            if commit.tree == ObjectId::ZERO {
                return Err(WalkError::BadCommit {
                    id,
                    error: object::ObjectError::BadCommit { offset: 0 },
                });
            }

            out.push(Name {
                id: commit.tree,
                kind: ObjectType::Tree,
            });
        }
    }

    out.extend(commit.parents.iter().map(|&parent| Name {
        id: parent,
        kind: ObjectType::Commit,
    }));

    Ok(())
}

fn tree(
    id: ObjectId,
    body: &[u8],
    out: &mut Vec<Name>,
    budget: &mut Budget,
) -> Result<(), WalkError> {
    for entry in object::entries(body) {
        let entry = entry.map_err(|error| WalkError::BadTree { id, error })?;
        let kind = match object::type_bits(entry.mode) {
            0o040000 => ObjectType::Tree,
            0o100000 | 0o120000 => ObjectType::Blob,
            // A submodule's commit, and what git's `canon_mode` reads as one.
            _ => continue,
        };

        budget.reserve(out, 1)?;
        out.push(Name { id: entry.id, kind });
    }

    Ok(())
}
