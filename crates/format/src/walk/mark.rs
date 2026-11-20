//! What garbage collection does with each stored object, once a walk over everything from the
//! refs is done: an object the walk reached is live, any other is dead. gc pages through the
//! stored objects with their types and asks of each ([`Reach::mark`]); it deletes nothing
//! until every page has been asked, so a refusal on any page stops it before it deletes.
//!
//! The walk meets a tree's files without reading them, so an id trees name only as a file
//! ([`Seen::Met`]) was never read. Stored as a blob, it is live and names nothing. Stored as a
//! commit, a tree or a tag (a tree that calls a tree a file, which a push refuses, so only old
//! stored data can hold it), what is below it was not met, and could be called dead though it
//! is reachable: that is refused ([`WalkError::Unfollowed`]), and gc deletes nothing.

use super::{Reach, Scope, Seen, WalkError};
use crate::object::{ObjectId, ObjectType};

/// What gc does with a stored object.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// A ref reaches it: kept, and taken out of quarantine if it is there.
    Live,
    /// No ref reaches it: deleted.
    Dead,
}

impl Reach {
    /// gc's verdict on the stored object `id`, of type `stored`: [`Verdict::Live`] if the walk
    /// reached it, [`Verdict::Dead`] if not. Each object asked about, refused or not, is one
    /// more of the walk's [`Reach::work`], as an answer is, once the walk can give a verdict.
    ///
    /// # Errors
    ///
    /// [`WalkError::NotEverything`] for a walk over history, which never reads a tree;
    /// [`WalkError::Unfinished`] before a step has said [`super::Ask::Done`] and
    /// [`WalkError::Broken`] after an error, as [`Reach::reached`]; and
    /// [`WalkError::Unfollowed`] for an object stored as a commit, a tree or a tag that trees
    /// name only as a file. None of them breaks the walk. [`WalkError::Invariant`] if the work
    /// would pass a `u64`, which no walk reaches.
    pub fn mark(&mut self, id: &ObjectId, stored: ObjectType) -> Result<Verdict, WalkError> {
        self.check_marking()?;
        self.count(1)?;

        match (self.seen(id)?, stored) {
            (None, _) => Ok(Verdict::Dead),
            (Some(Seen::Asked), _) | (Some(Seen::Met), ObjectType::Blob) => Ok(Verdict::Live),
            (Some(Seen::Met), kind @ (ObjectType::Commit | ObjectType::Tree | ObjectType::Tag)) => {
                Err(WalkError::Unfollowed { id: *id, kind })
            }
        }
    }

    /// That the walk can give gc a verdict: it is over everything, done and never broken. For
    /// a binding asked the verdict on no objects, so that it answers as for some.
    ///
    /// # Errors
    ///
    /// As [`Reach::mark`]: [`WalkError::NotEverything`], then [`WalkError::Unfinished`] or
    /// [`WalkError::Broken`].
    pub fn check_marking(&self) -> Result<(), WalkError> {
        match self.scope() {
            Scope::Everything => self.check_finished(),
            Scope::History => Err(WalkError::NotEverything),
        }
    }
}
