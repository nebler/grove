use super::{Budget, Read, Scope, WalkError};
use crate::object::{self, Link, ObjectId, ObjectType};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Name {
    pub(super) id: ObjectId,
    pub(super) how: How,
    pub(super) named_as: ObjectType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum How {
    Ask,
    Meet,
}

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
            Scope::Everything => tree(id, body, out, budget, UnknownMode::KeepAsBlob),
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

    match (scope, tree) {
        (Scope::Everything, false) => Err(WalkError::BadCommit {
            id,
            error: object::ObjectError::BadCommit { offset: 0 },
        }),
        (Scope::Everything, true) | (Scope::History, _) => Ok(()),
    }
}

pub(super) fn fetch_tree(
    id: ObjectId,
    body: &[u8],
    out: &mut Vec<Name>,
    budget: &mut Budget,
) -> Result<(), WalkError> {
    out.clear();
    tree(id, body, out, budget, UnknownMode::Skip)
}

#[derive(PartialEq, Eq)]
enum UnknownMode {
    KeepAsBlob,
    Skip,
}

fn tree(
    id: ObjectId,
    body: &[u8],
    out: &mut Vec<Name>,
    budget: &mut Budget,
    unknown: UnknownMode,
) -> Result<(), WalkError> {
    for entry in object::entries(body) {
        let entry = entry.map_err(|error| WalkError::BadTree { id, error })?;
        let mode = object::type_bits(entry.mode);
        let (how, named_as) = if mode == 0o040000 {
            (How::Ask, ObjectType::Tree)
        } else if mode == 0o160000
            || (unknown == UnknownMode::Skip && !matches!(mode, 0o100000 | 0o120000))
        {
            continue;
        } else {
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
