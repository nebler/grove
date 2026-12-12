use super::{Budget, Read, Scope, WalkError};
use crate::object::{self, Link, ObjectId, ObjectType};
use sha1::{Digest, Sha1};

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
            Scope::Everything => tree(id, body, out, budget, TreeModes::KeepAsBlob),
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
    tree(id, body, out, budget, TreeModes::Git)
}

enum TreeModes {
    KeepAsBlob,
    Git,
}

fn tree(
    id: ObjectId,
    body: &[u8],
    out: &mut Vec<Name>,
    budget: &mut Budget,
    modes: TreeModes,
) -> Result<(), WalkError> {
    for entry in object::entries(body) {
        let entry = entry.map_err(|error| WalkError::BadTree { id, error })?;

        if let Some(name) = named(&entry, &modes) {
            budget.reserve(out, 1)?;
            out.push(name);
        }
    }

    Ok(())
}

fn named(entry: &object::Entry<'_>, modes: &TreeModes) -> Option<Name> {
    let mode = object::type_bits(entry.mode);
    let skip = match modes {
        TreeModes::KeepAsBlob => entry.mode == object::SUBMODULE_MODE,
        TreeModes::Git => !matches!(mode, 0o040000 | 0o100000 | 0o120000),
    };

    if skip {
        return None;
    }

    let (how, named_as) = if mode == 0o040000 {
        (How::Ask, ObjectType::Tree)
    } else {
        (How::Meet, ObjectType::Blob)
    };

    Some(Name {
        id: entry.id,
        how,
        named_as,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Path(u64);

impl Path {
    pub(super) const ROOT: Self = Self(0);

    fn below(self, name: &[u8]) -> Self {
        let digest = Sha1::new()
            .chain_update(self.0.to_be_bytes())
            .chain_update(name)
            .finalize();
        let mut first = [0u8; 8];

        for (to, from) in first.iter_mut().zip(digest.iter()) {
            *to = *from;
        }

        Self(u64::from_be_bytes(first))
    }
}

pub(super) fn fetch_tree_at(
    id: ObjectId,
    body: &[u8],
    at: Path,
    out: &mut Vec<Name>,
    paths: &mut Vec<Path>,
    budget: &mut Budget,
) -> Result<(), WalkError> {
    out.clear();
    paths.clear();

    for entry in object::entries(body) {
        let entry = entry.map_err(|error| WalkError::BadTree { id, error })?;

        if let Some(name) = named(&entry, &TreeModes::Git) {
            let path = match name.how {
                How::Ask => at.below(entry.name),
                How::Meet => at,
            };

            budget.reserve(out, 1)?;
            out.push(name);
            budget.reserve(paths, 1)?;
            paths.push(path);
        }
    }

    Ok(())
}
