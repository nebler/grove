//! What an object names, as git's walk over objects (`list-objects.c`, `revision.c`) reads
//! them: a commit its tree and its parents, a tag the object it says, a tree each entry, a
//! directory as a tree and a file or a link as a blob. A submodule's entry names a commit of
//! another repository, so nothing here. An entry of a mode of no type git writes (`140000`,
//! say), which git's tree walker reads as a submodule's, is met as a file, as grove's
//! TypeScript keeps it: gc deletes less.
//!
//! Each name is one the walk asks for (it reads what the caller says the object is) or one it
//! only meets: a tree's file or link, which gc keeps and never reads, as grove's TypeScript
//! (`pointsAt` in `packages/store/src/gc.ts`) keeps it. A tag's object is always asked for,
//! whatever type the tag says: a tag that says `blob` of a tree would otherwise leave the
//! tree's contents unmet.
//!
//! Each name also says what it names the object as, which [`super::Check`] holds the object
//! to: a commit's tree a tree and its parents commits, a tag's object what its `type` line
//! says, a tree's directory a tree and any other entry a blob.

use super::{Budget, Read, Scope, WalkError};
use crate::object::{self, Link, ObjectId, ObjectType};

/// An id an object names, whether the walk asks for it, and the type the name says it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Name {
    pub(super) id: ObjectId,
    pub(super) how: How,
    pub(super) named_as: ObjectType,
}

/// What the walk does with a name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum How {
    /// Looks it up and reads it as what the caller finds it is.
    Ask,
    /// Counts it as met, without looking it up: a tree's file or link.
    Meet,
}

/// Puts into `out`, in the order the object holds them, the names of the object `id` of type
/// `read` with content `body` that a walk over `scope` follows: in [`Scope::History`] only a
/// commit's parents and a tag's object, in [`Scope::Everything`] all of them. `out` is grown
/// through `budget`, and nothing else is allocated: a commit's parents are read in place.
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
                how: How::Ask,
                named_as: tag.kind,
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
    let mut tree = false;

    for link in object::links(body) {
        let link = link.map_err(|error| WalkError::BadCommit { id, error })?;
        let (named, named_as) = match (link, scope) {
            (Link::Tree(_), Scope::History) => continue,
            (Link::Tree(t), Scope::Everything) => {
                tree = true;
                (t, ObjectType::Tree)
            }
            (Link::Parent(p), Scope::History | Scope::Everything) => (p, ObjectType::Commit),
        };

        budget.reserve(out, 1)?;
        out.push(Name {
            id: named,
            how: How::Ask,
            named_as,
        });
    }

    // A commit with no tree line, which git refuses ("bogus commit object"): a walk over
    // everything would miss the commit's files.
    match (scope, tree) {
        (Scope::Everything, false) => Err(WalkError::BadCommit {
            id,
            error: object::ObjectError::BadCommit { offset: 0 },
        }),
        (Scope::Everything, true) | (Scope::History, _) => Ok(()),
    }
}

fn tree(
    id: ObjectId,
    body: &[u8],
    out: &mut Vec<Name>,
    budget: &mut Budget,
) -> Result<(), WalkError> {
    for entry in object::entries(body) {
        let entry = entry.map_err(|error| WalkError::BadTree { id, error })?;
        let (how, named_as) = if object::type_bits(entry.mode) == 0o040000 {
            (How::Ask, ObjectType::Tree)
        } else if entry.mode == object::SUBMODULE_MODE {
            // A submodule's commit, of another repository.
            continue;
        } else {
            // A file or a link; and a mode git does not write: one of no type, which git's
            // `canon_mode` reads as a submodule's, or a submodule's type bits in any other
            // bytes than the six git writes ("160644", "0160000"). The TypeScript's `pointsAt`
            // passes over "160000" alone and keeps each of these as a file: push refuses
            // them, so only old stored data holds one, and kept it deletes less.
            (How::Meet, ObjectType::Blob)
        };

        budget.reserve(out, 1)?;
        out.push(Name {
            id: entry.id,
            how,
            named_as,
        });
    }

    Ok(())
}
