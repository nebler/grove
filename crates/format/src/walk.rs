mod check;
mod idmap;
mod mark;
mod names;
mod plan;
mod reach;
mod select;

pub use check::{Check, CheckStep, Keep, Problem, Refusal, SpecialFound};
pub use idmap::{IdMap, Iter};
pub use mark::Verdict;
pub use plan::{Entry, Plan, PlanStep};
pub use reach::{Ids, Reach, Seen};
pub use select::{Known, Page, Select, SelectStep};

use crate::fsck::FsckError;
use crate::object::{ObjectError, ObjectId, ObjectType};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_bytes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    History,
    Everything,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Read {
    Commit,
    Tree,
    Tag,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Found<'a> {
    Missing,
    Whole(ObjectType),
    Unread(ObjectType),
    Body(Read, &'a [u8]),
    Spent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask<'a> {
    Look(&'a [ObjectId]),
    Wait,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalkError {
    TooLarge { max: usize },
    OutOfMemory { size: usize },
    BadCommit { id: ObjectId, error: ObjectError },
    BadTree { id: ObjectId, error: ObjectError },
    BadTag { id: ObjectId },
    Unasked { id: ObjectId },
    LateTips,
    Partial { id: ObjectId },
    Broken,
    Unfinished,
    NotEverything,
    Unfollowed { id: ObjectId, kind: ObjectType },
    RootOpen,
    LateOffer,
    NoRoot,
    Unsettled,
    Unchecked { id: ObjectId, error: FsckError },
    Cycle { id: ObjectId },
    Absent { id: ObjectId },
    UnaskedPage,
    FileAndTree { id: ObjectId },
    Invariant(&'static str),
}

impl WalkError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TooLarge { .. } => "walk.too_large",
            Self::OutOfMemory { .. } => "walk.out_of_memory",
            Self::BadCommit { .. } => "walk.bad_commit",
            Self::BadTree { .. } => "walk.bad_tree",
            Self::BadTag { .. } => "walk.bad_tag",
            Self::Unasked { .. } => "walk.unasked",
            Self::LateTips => "walk.late_tips",
            Self::Partial { .. } => "walk.partial",
            Self::Broken => "walk.broken",
            Self::Unfinished => "walk.unfinished",
            Self::NotEverything => "walk.not_everything",
            Self::Unfollowed { .. } => "walk.unfollowed",
            Self::RootOpen => "walk.root_open",
            Self::LateOffer => "walk.late_offer",
            Self::NoRoot => "walk.no_root",
            Self::Unsettled => "walk.unsettled",
            Self::Unchecked { .. } => "walk.unchecked",
            Self::Cycle { .. } => "walk.cycle",
            Self::Absent { .. } => "walk.absent",
            Self::UnaskedPage => "walk.unasked_page",
            Self::FileAndTree { .. } => "walk.file_and_tree",
            Self::Invariant(_) => "walk.invariant",
        }
    }
}

impl fmt::Display for WalkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge { max } => write!(f, "the walk would hold over {max} bytes"),
            Self::OutOfMemory { size } => write!(f, "no memory for {size} bytes for the walk"),
            Self::BadCommit { id, error } => write!(f, "commit {id}: {error}"),
            Self::BadTree { id, error } => write!(f, "tree {id}: {error}"),
            Self::BadTag { id } => write!(f, "tag {id}: no object and type lines"),
            Self::Unasked { id } => write!(f, "an answer for {id}, which the walk did not ask for"),
            Self::LateTips => write!(f, "refs handed in after the walk started"),
            Self::Partial { id } => {
                write!(f, "an answer for {id} below which the walk cannot go on")
            }
            Self::Broken => write!(f, "the walk was driven on after an error"),
            Self::Unfinished => write!(f, "the walk was asked what it reached before it was done"),
            Self::NotEverything => write!(f, "a walk over history was asked what gc keeps"),
            Self::Unfollowed { id, kind } => write!(
                f,
                "{} {id} is named only as a file: what is below it was not met",
                kind.name()
            ),
            Self::RootOpen => write!(f, "a root handed in before the last was settled"),
            Self::LateOffer => write!(f, "an object offered after the check was given a root"),
            Self::NoRoot => write!(f, "the check was stepped with no root to walk"),
            Self::Unsettled => write!(
                f,
                "the check was asked what a root reached before it was settled whole"
            ),
            Self::Unchecked { id, error } => write!(f, "{id} could not be checked: {error}"),
            Self::Cycle { id } => write!(f, "{id} is below itself: the graph cannot be judged"),
            Self::Absent { id } => write!(f, "{id} is to be sent and is not stored"),
            Self::UnaskedPage => write!(f, "a page of ids the walk did not ask for"),
            Self::FileAndTree { id } => write!(f, "{id} is named as a file and as a directory"),
            Self::Invariant(what) => write!(f, "the walk is broken: {what}"),
        }
    }
}

impl std::error::Error for WalkError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::BadCommit { error, .. } | Self::BadTree { error, .. } => Some(error),
            Self::Unchecked { error, .. } => Some(error),
            Self::TooLarge { .. }
            | Self::OutOfMemory { .. }
            | Self::BadTag { .. }
            | Self::Unasked { .. }
            | Self::LateTips
            | Self::Partial { .. }
            | Self::Broken
            | Self::Unfinished
            | Self::NotEverything
            | Self::Unfollowed { .. }
            | Self::RootOpen
            | Self::LateOffer
            | Self::NoRoot
            | Self::Unsettled
            | Self::Cycle { .. }
            | Self::Absent { .. }
            | Self::UnaskedPage
            | Self::FileAndTree { .. }
            | Self::Invariant(_) => None,
        }
    }
}

impl crate::CodedError for WalkError {
    fn code(&self) -> &'static str {
        WalkError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        match self {
            Self::BadCommit { error, .. } | Self::BadTree { error, .. } => Some(error.code()),
            Self::Unchecked { error, .. } => Some(error.code()),
            Self::TooLarge { .. }
            | Self::OutOfMemory { .. }
            | Self::BadTag { .. }
            | Self::Unasked { .. }
            | Self::LateTips
            | Self::Partial { .. }
            | Self::Broken
            | Self::Unfinished
            | Self::NotEverything
            | Self::Unfollowed { .. }
            | Self::RootOpen
            | Self::LateOffer
            | Self::NoRoot
            | Self::Unsettled
            | Self::Cycle { .. }
            | Self::Absent { .. }
            | Self::UnaskedPage
            | Self::FileAndTree { .. }
            | Self::Invariant(_) => None,
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::TooLarge { .. } => crate::Blame::Limit,
            Self::BadCommit { error, .. } | Self::BadTree { error, .. } => {
                crate::CodedError::blame(error)
            }
            Self::Unchecked { error, .. } => crate::CodedError::blame(error),
            Self::BadTag { .. }
            | Self::Unfollowed { .. }
            | Self::Cycle { .. }
            | Self::Absent { .. }
            | Self::FileAndTree { .. } => crate::Blame::Input,
            Self::OutOfMemory { .. }
            | Self::Unasked { .. }
            | Self::LateTips
            | Self::Partial { .. }
            | Self::Broken
            | Self::Unfinished
            | Self::NotEverything
            | Self::RootOpen
            | Self::LateOffer
            | Self::NoRoot
            | Self::Unsettled
            | Self::UnaskedPage
            | Self::Invariant(_) => crate::Blame::Host,
        }
    }
}

pub(crate) struct Budget {
    max: usize,
    held: usize,
}

impl Budget {
    pub(crate) fn new(limits: Limits) -> Self {
        Self {
            max: limits.max_bytes,
            held: 0,
        }
    }

    pub(crate) fn held(&self) -> usize {
        self.held
    }

    pub(crate) fn max(&self) -> usize {
        self.max
    }

    pub(crate) fn reserve<T>(
        &mut self,
        v: &mut Vec<T>,
        additional: usize,
    ) -> Result<(), WalkError> {
        let want = self.wanted(v, additional)?;

        if want <= v.capacity() {
            return Ok(());
        }

        let doubled = v.capacity().checked_mul(2).unwrap_or(want).max(want);

        if self.fits(v, doubled) {
            self.grow(v, doubled)
        } else {
            self.grow(v, self.most(v).min(doubled).max(want))
        }
    }

    pub(crate) fn reserve_exact<T>(
        &mut self,
        v: &mut Vec<T>,
        additional: usize,
    ) -> Result<(), WalkError> {
        let want = self.wanted(v, additional)?;

        if want <= v.capacity() {
            return Ok(());
        }

        self.grow(v, want)
    }

    pub(crate) fn count<T>(&mut self, v: &Vec<T>) -> Result<(), WalkError> {
        self.held = self
            .held
            .checked_add(bytes_of::<T>(v.capacity())?)
            .ok_or(WalkError::Invariant("a count past the address space"))?;

        Ok(())
    }

    pub(crate) fn free<T>(&mut self, v: Vec<T>) -> Result<(), WalkError> {
        let bytes = bytes_of::<T>(v.capacity())?;

        self.held = self.held.checked_sub(bytes).ok_or(WalkError::Invariant(
            "a vector freed that was never counted",
        ))?;

        Ok(())
    }

    fn wanted<T>(&self, v: &[T], additional: usize) -> Result<usize, WalkError> {
        v.len()
            .checked_add(additional)
            .ok_or(WalkError::TooLarge { max: self.max })
    }

    fn fits<T>(&self, v: &Vec<T>, capacity: usize) -> bool {
        self.after(v, capacity).is_some_and(|held| held <= self.max)
    }

    fn most<T>(&self, v: &Vec<T>) -> usize {
        let left = bytes_of::<T>(v.capacity())
            .ok()
            .and_then(|now| self.held.checked_sub(now))
            .and_then(|others| self.max.checked_sub(others))
            .map(|left| left.min(isize::MAX.unsigned_abs()));

        match (left, size_of::<T>()) {
            (_, 0) => usize::MAX,
            (Some(left), size) => left.checked_div(size).unwrap_or(0),
            (None, _) => 0,
        }
    }

    fn after<T>(&self, v: &Vec<T>, capacity: usize) -> Option<usize> {
        let now = bytes_of::<T>(v.capacity()).ok()?;

        self.held
            .checked_sub(now)?
            .checked_add(bytes_of::<T>(capacity).ok()?)
    }

    fn grow<T>(&mut self, v: &mut Vec<T>, capacity: usize) -> Result<(), WalkError> {
        let too_large = WalkError::TooLarge { max: self.max };
        let held = self.after(v, capacity).ok_or(too_large)?;

        if held > self.max {
            return Err(too_large);
        }

        let additional = capacity
            .checked_sub(v.len())
            .ok_or(WalkError::Invariant("a vector grown to less than it holds"))?;

        v.try_reserve_exact(additional)
            .map_err(|_| WalkError::OutOfMemory {
                size: bytes_of::<T>(additional).unwrap_or(usize::MAX),
            })?;

        let given = bytes_of::<T>(v.capacity())?;
        let before = bytes_of::<T>(capacity)?;

        self.held = held
            .checked_sub(before)
            .and_then(|h| h.checked_add(given))
            .ok_or(WalkError::Invariant("a count past the address space"))?;

        Ok(())
    }
}

fn bytes_of<T>(capacity: usize) -> Result<usize, WalkError> {
    capacity
        .checked_mul(size_of::<T>())
        .ok_or(WalkError::Invariant("a vector past the address space"))
}
