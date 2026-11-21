//! What a selection keeps of each id it meets: the id map, which ranks the ids in the order
//! met, and by rank the id's flags and the slot of its record; while history is walked, the id
//! itself, so that the walk's queues can hold ranks.

use super::super::{Budget, IdMap, Limits, WalkError, idmap};
use crate::object::{ObjectId, ObjectType};

/// What a selection knows of an id met, as bits: the type an answer gave it in the low three
/// ([`Flags::kind`]), and each of the flags below.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Flags(u16);

const TYPE_BITS: u16 = 0b111;

/// A commit read: its slot is its record's.
pub(super) const COMMIT_READ: Flags = Flags(1 << 3);
/// A tag read: its slot is its target's.
pub(super) const TAG_READ: Flags = Flags(1 << 4);
/// A common commit reaches it.
pub(super) const HAD: Flags = Flags(1 << 5);
pub(super) const MET_BY_WANTS: Flags = Flags(1 << 6);
pub(super) const SENT: Flags = Flags(1 << 7);
/// In the tree of a border commit: the client has it.
pub(super) const KNOWN: Flags = Flags(1 << 8);
pub(super) const BORDER: Flags = Flags(1 << 9);
pub(super) const HANDED_OUT: Flags = Flags(1 << 10);
/// Put in a list being made, which holds each id once.
pub(super) const LISTED: Flags = Flags(1 << 11);
pub(super) const TAG_REF: Flags = Flags(1 << 12);
/// A link of a chain include-tag read.
pub(super) const CHAIN_LINK: Flags = Flags(1 << 13);
const NAMED_AS_FILE: Flags = Flags(1 << 14);
const NAMED_AS_TREE: Flags = Flags(1 << 15);

impl Flags {
    const NONE: Self = Self(0);

    /// Whether every flag of `flags` is set.
    pub(super) fn has(self, flags: Self) -> bool {
        self.0 & flags.0 == flags.0
    }

    pub(super) fn has_any(self, flags: Self) -> bool {
        self.0 & flags.0 != 0
    }

    /// The type an answer gave the id; none for none yet.
    pub(super) fn kind(self) -> Option<ObjectType> {
        match self.0 & TYPE_BITS {
            1 => Some(ObjectType::Commit),
            2 => Some(ObjectType::Tree),
            3 => Some(ObjectType::Blob),
            4 => Some(ObjectType::Tag),
            _ => None,
        }
    }

    fn with_kind(self, kind: ObjectType) -> Self {
        let bits = match kind {
            ObjectType::Commit => 1,
            ObjectType::Tree => 2,
            ObjectType::Blob => 3,
            ObjectType::Tag => 4,
        };

        Self((self.0 & !TYPE_BITS) | bits)
    }
}

impl std::ops::BitOr for Flags {
    type Output = Self;

    fn bitor(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}

/// An id's place in the order the selection met it: its place in the id map, and in `flags`
/// and `slots`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Rank(u32);

/// How a tree names an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NamedAs {
    File,
    Tree,
}

const NO_SLOT: u32 = u32::MAX;

/// Every id met, by rank: 6 bytes each beside the map's 24, and 20 more while history is
/// walked. Each tag read's target is kept at its slot.
pub(super) struct Graph {
    ids: IdMap,
    flags: Vec<Flags>,
    slots: Vec<u32>,
    by_rank: Vec<ObjectId>,
    keep_ids: bool,
    targets: Vec<ObjectId>,
    work: u64,
}

impl Graph {
    pub(super) fn new(limits: Limits) -> Self {
        Self {
            ids: IdMap::new(limits),
            flags: Vec::new(),
            slots: Vec::new(),
            by_rank: Vec::new(),
            keep_ids: true,
            targets: Vec::new(),
            work: 0,
        }
    }

    /// Gives each of `ids` not met yet a rank and a place in the table.
    pub(super) fn meet(&mut self, ids: &[ObjectId]) -> Result<(), WalkError> {
        if self.keep_ids {
            self.ids.budget().reserve(&mut self.by_rank, ids.len())?;
        }

        let fresh = self.ids.insert(ids)?;

        if self.keep_ids {
            self.by_rank.extend_from_slice(fresh);
        }

        let len = self.ids.len();
        let budget = self.ids.budget();

        if let Some(more) = len.checked_sub(self.flags.len()).filter(|&m| m > 0) {
            budget.reserve(&mut self.flags, more)?;
            self.flags.resize(len, Flags::NONE);
            budget.reserve(&mut self.slots, more)?;
            self.slots.resize(len, NO_SLOT);
        }

        Ok(())
    }

    /// From here on ids met are not kept by rank, and those kept are freed: the queues that
    /// held ranks are gone.
    pub(super) fn forget_ids(&mut self) -> Result<(), WalkError> {
        self.keep_ids = false;
        self.ids.budget().free(std::mem::take(&mut self.by_rank))
    }

    pub(super) fn get(&self, id: &ObjectId) -> Option<Rank> {
        self.ids.get(id).map(Rank)
    }

    /// The rank of `id`, which was met.
    pub(super) fn rank(&self, id: &ObjectId) -> Result<Rank, WalkError> {
        self.get(id)
            .ok_or(WalkError::Invariant("an id met and not held"))
    }

    /// The id of `rank`, while history is walked.
    pub(super) fn id(&self, rank: Rank) -> Result<ObjectId, WalkError> {
        self.by_rank
            .get(rank.index()?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no id"))
    }

    pub(super) fn flags(&self, rank: Rank) -> Result<Flags, WalkError> {
        self.flags
            .get(rank.index()?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no flags"))
    }

    fn flags_mut(&mut self, rank: Rank) -> Result<&mut Flags, WalkError> {
        self.flags
            .get_mut(rank.index()?)
            .ok_or(WalkError::Invariant("a rank with no flags"))
    }

    pub(super) fn set(&mut self, rank: Rank, flag: Flags) -> Result<(), WalkError> {
        let flags = self.flags_mut(rank)?;

        *flags = *flags | flag;

        Ok(())
    }

    pub(super) fn unset(&mut self, rank: Rank, flag: Flags) -> Result<(), WalkError> {
        let flags = self.flags_mut(rank)?;

        *flags = Flags(flags.0 & !flag.0);

        Ok(())
    }

    pub(super) fn set_kind(&mut self, rank: Rank, kind: ObjectType) -> Result<(), WalkError> {
        let flags = self.flags_mut(rank)?;

        *flags = flags.with_kind(kind);

        Ok(())
    }

    pub(super) fn slot(&self, rank: Rank) -> Result<usize, WalkError> {
        let slot = self
            .slots
            .get(rank.index()?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no slot"))?;

        index(slot)
    }

    /// Gives `rank` the slot `len`, its record's place in a vector of that length.
    pub(super) fn set_slot(&mut self, rank: Rank, len: usize) -> Result<(), WalkError> {
        let slot = u32::try_from(len)
            .ok()
            .filter(|&s| s != NO_SLOT)
            .ok_or(WalkError::TooLarge { max: self.max() })?;

        *self
            .slots
            .get_mut(rank.index()?)
            .ok_or(WalkError::Invariant("a rank with no slot"))? = slot;

        Ok(())
    }

    /// Records that a tree names `id` (of rank `rank`) as a tree, or as a file. Named both
    /// ways, what is below it would go unsent or unknown: [`WalkError::FileAndTree`].
    pub(super) fn named(
        &mut self,
        id: ObjectId,
        rank: Rank,
        named_as: NamedAs,
    ) -> Result<(), WalkError> {
        let (this, other) = match named_as {
            NamedAs::Tree => (NAMED_AS_TREE, NAMED_AS_FILE),
            NamedAs::File => (NAMED_AS_FILE, NAMED_AS_TREE),
        };

        if self.flags(rank)?.has(other) {
            return Err(WalkError::FileAndTree { id });
        }

        self.set(rank, this)
    }

    /// Keeps what the tag `id` (of rank `rank`) names, and meets it.
    pub(super) fn record_target(
        &mut self,
        id: ObjectId,
        rank: Rank,
        target: ObjectId,
    ) -> Result<(), WalkError> {
        let flags = self.flags(rank)?;

        if flags.has(COMMIT_READ) {
            return Err(WalkError::Partial { id });
        }

        self.meet(&[target])?;

        if flags.has(TAG_READ) {
            let slot = self.slot(rank)?;

            *self
                .targets
                .get_mut(slot)
                .ok_or(WalkError::Invariant("a tag with no target"))? = target;

            return Ok(());
        }

        self.set_slot(rank, self.targets.len())?;
        self.ids.budget().reserve(&mut self.targets, 1)?;
        self.targets.push(target);
        self.set(rank, TAG_READ)?;
        self.set_kind(rank, ObjectType::Tag)
    }

    /// What the tag of rank `rank`, which was read, names.
    pub(super) fn target(&self, rank: Rank) -> Result<ObjectId, WalkError> {
        self.targets
            .get(self.slot(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a tag read with no target"))
    }

    /// Puts into `out` each rank of `from` that has none of `skip`'s flags, each once, in the
    /// order of `from`.
    pub(super) fn once(
        &mut self,
        from: &[Rank],
        skip: Flags,
        out: &mut Vec<Rank>,
    ) -> Result<(), WalkError> {
        self.ids.budget().reserve(out, from.len())?;

        for &r in from {
            if !self.flags(r)?.has_any(skip | LISTED) {
                self.set(r, LISTED)?;
                out.push(r);
            }
        }

        for &r in from {
            self.unset(r, LISTED)?;
        }

        self.count(from.len())
    }

    /// As [`Graph::once`], of ids.
    pub(super) fn once_ids(
        &mut self,
        from: &[ObjectId],
        skip: Flags,
        out: &mut Vec<ObjectId>,
    ) -> Result<(), WalkError> {
        self.ids.budget().reserve(out, from.len())?;

        for id in from {
            let rank = self.rank(id)?;

            if !self.flags(rank)?.has_any(skip | LISTED) {
                self.set(rank, LISTED)?;
                out.push(*id);
            }
        }

        for id in from {
            self.unset(self.rank(id)?, LISTED)?;
        }

        self.count(from.len())
    }

    pub(super) fn budget(&mut self) -> &mut Budget {
        self.ids.budget()
    }

    pub(super) fn max(&mut self) -> usize {
        self.ids.budget().max()
    }

    pub(super) fn bytes(&self) -> usize {
        self.ids.bytes()
    }

    pub(super) fn work(&self) -> u64 {
        self.work
    }

    pub(super) fn count(&mut self, n: usize) -> Result<(), WalkError> {
        // One for each id or name handled: no walk handles 2^64.
        self.work = u64::try_from(n)
            .ok()
            .and_then(|n| self.work.checked_add(n))
            .ok_or(WalkError::Invariant("work past a u64"))?;

        Ok(())
    }

    pub(super) fn known(&self) -> Known<'_> {
        Known {
            ids: self.ids.iter(),
            flags: &self.flags,
        }
    }

    /// The map and the flags and slots by rank, for the plan, with the work done.
    pub(super) fn into_parts(self) -> (IdMap, Vec<Flags>, Vec<u32>, u64) {
        (self.ids, self.flags, self.slots, self.work)
    }
}

/// The trees and blobs a finished selection found the client has, in the order of the ids. It
/// borrows the selection (`'a`) and allocates nothing.
pub struct Known<'a> {
    ids: idmap::Iter<'a>,
    flags: &'a [Flags],
}

impl Iterator for Known<'_> {
    type Item = ObjectId;

    fn next(&mut self) -> Option<ObjectId> {
        loop {
            let (id, rank) = self.ids.next()?;
            let known = usize::try_from(rank)
                .ok()
                .and_then(|r| self.flags.get(r))
                .is_some_and(|f| f.has(KNOWN));

            if known {
                return Some(id);
            }
        }
    }
}

pub(super) fn index(n: u32) -> Result<usize, WalkError> {
    usize::try_from(n).map_err(|_| WalkError::Invariant("a number past a usize"))
}

impl Rank {
    pub(super) fn index(self) -> Result<usize, WalkError> {
        index(self.0)
    }
}
