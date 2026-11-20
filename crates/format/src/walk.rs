//! Walks over a repository's objects that the caller looks up. Nothing here reads a store: a
//! walk names the ids it needs, the caller looks each one up and answers it, and the walk goes
//! on from the answers. The bodies the caller hands in are borrowed for one call and never
//! kept; a walk keeps ids and its own small records, every byte of them counted against the
//! caller's [`Limits`] (which say what that bounds, between calls and within one).
//!
//! [`Reach`] finds which of some ids the refs reach, as a fetch asks of its wants and haves,
//! or marks everything they reach, as gc does; [`Reach::mark`] then says of each stored object
//! whether gc keeps it ([`Verdict`]). [`Check`] decides whether what a ref's new target
//! reaches is there and well formed, before a push moves the ref. [`Select`] chooses what a
//! fetch sends, and its [`Plan`] which of that goes as deltas, and in what order. [`IdMap`] is
//! the set of ids a walk has met.
//!
//! A walk is driven as [`crate::pack::Ingest`] is: the caller calls `step`, which hands out
//! ids to look up ([`Ask::Look`], [`CheckStep::Look`]), says it must have an answer before it
//! can go on ([`Ask::Wait`]) or that it is done ([`Ask::Done`], [`CheckStep::Settled`]); and
//! answers each id it was handed with what it found ([`Found`]), in any order and whenever it
//! likes before the walk waits on it. Once a call fails, the walk is broken: every later call
//! fails too.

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

/// The most memory a walk may hold of its own between calls: its ids, its lists and its
/// scratch space, each vector counted by its capacity. Inside a call, a vector being grown
/// holds its old room and its new for a moment, so the most held at once is up to twice the
/// limit. Not counted: the bodies the caller hands in, and the walk's own struct, of a fixed
/// size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_bytes: usize,
}

/// Which objects a walk goes through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// Commits and tags: a commit's parents and a tag's object, never a commit's tree. What a
    /// fetch looks through for its wants and haves.
    History,
    /// Every commit, tree and tag, and the blobs trees and tags name: a tree's files it only
    /// meets, without asking for them; a tag's object it asks for whatever its type. What gc
    /// keeps.
    Everything,
}

/// A type of object whose body a walk reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Read {
    Commit,
    Tree,
    Tag,
}

/// The caller's answer for an id a walk handed out. A body is borrowed for the call alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Found<'a> {
    /// The caller has no such object, or none it will let the walk see.
    Missing,
    /// The object is there and known whole: the walk does not go below it. A [`Reach`] over
    /// [`Scope::History`] takes it; over everything it is refused ([`WalkError::Partial`]). A
    /// [`Check`] takes it, for an object out of quarantine, which an earlier push found whole.
    Whole(ObjectType),
    /// The object is there; its body was not brought (a blob, or a type the walk does not
    /// read). A [`Reach`] over history takes any type; over everything, and a [`Check`], only a
    /// blob.
    Unread(ObjectType),
    /// The object's body, inflated, of the type given.
    Body(Read, &'a [u8]),
    /// The caller's budget for the walk ran out before this object could be read: the walk
    /// stops here, as if what it had not met were not there. Only a [`Reach`] over
    /// [`Scope::History`] takes it: over everything, and in a [`Check`], it is refused.
    Spent,
}

/// What a walk needs next. `Look` borrows from the walk until it is next called.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask<'a> {
    /// Ids to look up, each to be answered once.
    Look(&'a [ObjectId]),
    /// Every id the walk can hand out now is out: it can go no further until more are
    /// answered.
    Wait,
    /// The walk is over.
    Done,
}

/// Why a walk stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalkError {
    /// Holding more would take the walk past `max` bytes, the caller's limit.
    TooLarge { max: usize },
    /// No memory could be had for `size` more bytes, within the limit.
    OutOfMemory { size: usize },
    /// The commit `id` could not be read: a tree or parent line without an id, or no tree
    /// line where the walk needs the commit's tree.
    BadCommit { id: ObjectId, error: ObjectError },
    /// The tree `id` could not be read: an entry cut short, or one git's tree walker refuses.
    BadTree { id: ObjectId, error: ObjectError },
    /// The tag `id` does not start with an `object` line and a `type` line naming one of the
    /// four types.
    BadTag { id: ObjectId },
    /// The caller answered `id`, which the walk had not handed out, or had handed out and
    /// been answered for already.
    Unasked { id: ObjectId },
    /// The caller handed in refs once the walk had started on them.
    LateTips,
    /// The caller answered `id` with something a walk over everything, or a [`Check`], cannot
    /// go on from: its budget spent, or the object known whole or not read though it is no
    /// blob (a check takes an object known whole, but not one unread). The walk would stop
    /// below `id`, and what is there would go unmet.
    Partial { id: ObjectId },
    /// The walk was driven, or asked what it reached, after an error broke it.
    Broken,
    /// The walk was asked what it reached before it was done.
    Unfinished,
    /// A walk over history was asked what gc keeps: it never read a tree, so it cannot say.
    NotEverything,
    /// The stored object `id` is of `kind`, a commit, a tree or a tag, and trees name it only
    /// as a file: the walk never read it, so what is below it was not met, and gc must delete
    /// nothing. Only stored data a push would have refused holds one.
    Unfollowed { id: ObjectId, kind: ObjectType },
    /// A root was handed to a [`Check`] before the last one was settled.
    RootOpen,
    /// A [`Check`] was stepped with no root to walk: before the first, or after it forgot.
    NoRoot,
    /// A [`Check`] was asked what a root reached before the root was settled whole: none was
    /// settled, or the last was refused.
    Unsettled,
    /// A [`Check`] could not check the object `id`: git's check of it found no memory, or
    /// broke. No verdict on the object.
    Unchecked { id: ObjectId, error: FsckError },
    /// A [`Check`] found the object `id` below itself: only ids that are not the hashes of
    /// their bodies make a cycle, and a graph with one cannot be judged (the TypeScript counts
    /// the object whole there). The input's fault.
    Cycle { id: ObjectId },
    /// A [`Select`] found the object `id` missing, which the wants reach and the client
    /// lacks: it cannot be sent, nor what is below it. Only stored data a push would have
    /// refused holds one.
    Absent { id: ObjectId },
    /// A page of ids was handed to a [`Select`] that had asked for none, or had had its last.
    UnaskedPage,
    /// A [`Select`] met `id` named by trees both as a file and as a directory: it does not
    /// read a file's body, so what is below `id` would go unsent. No two objects of two types
    /// share an id, so only stored data a push would have refused holds one.
    FileAndTree { id: ObjectId },
    /// The walk found its own records broken: a bug here, not the input's fault.
    Invariant(&'static str),
}

impl WalkError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged.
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
            | Self::NoRoot
            | Self::Unsettled
            | Self::Cycle { .. }
            | Self::Absent { .. }
            | Self::UnaskedPage
            | Self::FileAndTree { .. }
            | Self::Invariant(_) => None,
        }
    }

    fn is_limit(&self) -> bool {
        match self {
            Self::TooLarge { .. } => true,
            Self::OutOfMemory { .. }
            | Self::BadCommit { .. }
            | Self::BadTree { .. }
            | Self::BadTag { .. }
            | Self::Unasked { .. }
            | Self::LateTips
            | Self::Partial { .. }
            | Self::Broken
            | Self::Unfinished
            | Self::NotEverything
            | Self::Unfollowed { .. }
            | Self::RootOpen
            | Self::NoRoot
            | Self::Unsettled
            | Self::Unchecked { .. }
            | Self::Cycle { .. }
            | Self::Absent { .. }
            | Self::UnaskedPage
            | Self::FileAndTree { .. }
            | Self::Invariant(_) => false,
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::TooLarge { .. } => crate::Blame::Limit,
            // A body is the input's to blame, unless reading it wanted memory the host lacked.
            Self::BadCommit { error, .. } | Self::BadTree { error, .. } => {
                crate::CodedError::blame(error)
            }
            // Only an object's check that could not be made: the host's.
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
            | Self::NoRoot
            | Self::Unsettled
            | Self::UnaskedPage
            | Self::Invariant(_) => crate::Blame::Host,
        }
    }
}

/// What a walk holds against its limit. Every vector a walk grows is grown through it, so the
/// count is of what was allocated (capacity, not length) and a refusal leaves the vector as it
/// was.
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

    /// The bytes held now.
    pub(crate) fn held(&self) -> usize {
        self.held
    }

    /// The limit.
    pub(crate) fn max(&self) -> usize {
        self.max
    }

    /// Room in `v` for `additional` more, at least doubling its capacity where the limit lets
    /// it, so a vector pushed to one batch at a time is not copied each time. Where doubling
    /// would pass the limit, it grows to the most the limit lets (if that is room enough), so
    /// it is grown at most once more before it is refused, not once a push.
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

    /// Room in `v` for exactly `additional` more: for a vector whose length is final.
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

    /// Counts `v`'s room as held: for a walk that keeps `v` after its count was cleared
    /// ([`IdMap::recount`]).
    pub(crate) fn count<T>(&mut self, v: &Vec<T>) -> Result<(), WalkError> {
        self.held = self
            .held
            .checked_add(bytes_of::<T>(v.capacity())?)
            .ok_or(WalkError::Invariant("a count past the address space"))?;

        Ok(())
    }

    /// Frees `v` and what it held.
    pub(crate) fn free<T>(&mut self, v: Vec<T>) -> Result<(), WalkError> {
        let bytes = bytes_of::<T>(v.capacity())?;

        self.held = self.held.checked_sub(bytes).ok_or(WalkError::Invariant(
            "a vector freed that was never counted",
        ))?;

        Ok(())
    }

    /// The capacity `v` needs for `additional` more.
    fn wanted<T>(&self, v: &[T], additional: usize) -> Result<usize, WalkError> {
        v.len()
            .checked_add(additional)
            .ok_or(WalkError::TooLarge { max: self.max })
    }

    /// Whether growing `v` to `capacity` stays within the limit.
    fn fits<T>(&self, v: &Vec<T>, capacity: usize) -> bool {
        self.after(v, capacity).is_some_and(|held| held <= self.max)
    }

    /// The largest capacity of `v` within the limit, and within what one allocation may be
    /// (`isize::MAX` bytes): what is left with `v`'s own room given back, in values of `T`. A
    /// type of no size takes none, so any capacity fits.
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

    /// What would be held with `v` at `capacity`; `None` past the address space.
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

        // The allocator may give more than was asked for; what it gave is what is held.
        let given = bytes_of::<T>(v.capacity())?;
        let before = bytes_of::<T>(capacity)?;

        self.held = held
            .checked_sub(before)
            .and_then(|h| h.checked_add(given))
            .ok_or(WalkError::Invariant("a count past the address space"))?;

        Ok(())
    }
}

/// The bytes `capacity` values of `T` take.
fn bytes_of<T>(capacity: usize) -> Result<usize, WalkError> {
    capacity
        .checked_mul(size_of::<T>())
        .ok_or(WalkError::Invariant("a vector past the address space"))
}
