//! What a selection keeps of each id it meets: the id map, which ranks the ids in the order
//! met, and by rank the id's flags and the slot of its record; while history is walked, the id
//! itself, so that the walk's queues can hold ranks.

use super::super::{Budget, IdMap, Limits, WalkError, idmap};
use crate::object::{ObjectId, ObjectType};

/// The low three bits: the type an answer gave the id (0 for none yet).
pub(super) const KIND: u16 = 0b111;
/// A commit read: its slot is its record's.
pub(super) const COMMIT_READ: u16 = 1 << 3;
/// A tag read: its slot is its target's.
pub(super) const TAG_READ: u16 = 1 << 4;
/// A common commit reaches it.
pub(super) const HAD: u16 = 1 << 5;
/// The wants' walk met it.
pub(super) const MET: u16 = 1 << 6;
pub(super) const SENT: u16 = 1 << 7;
/// In the tree of a border commit: the client has it.
pub(super) const KNOWN: u16 = 1 << 8;
pub(super) const BORDER: u16 = 1 << 9;
/// Handed out and not answered.
pub(super) const OUT: u16 = 1 << 10;
/// Put in a list being made, which holds each id once.
pub(super) const MARK: u16 = 1 << 11;
/// A tag ref's id.
pub(super) const TIP: u16 = 1 << 12;
/// A link of a chain include-tag read.
pub(super) const TAGGED: u16 = 1 << 13;
/// Named by a tree as a file, or (a commit's tree, a tree met, a directory) as a tree.
pub(super) const AS_FILE: u16 = 1 << 14;
pub(super) const AS_TREE: u16 = 1 << 15;

const NO_SLOT: u32 = u32::MAX;

/// Every id met, by rank: 6 bytes each beside the map's 24, and 20 more while history is
/// walked. Each tag read's target is kept at its slot.
pub(super) struct Graph {
    ids: IdMap,
    flags: Vec<u16>,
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
            self.flags.resize(len, 0);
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

    pub(super) fn get(&self, id: &ObjectId) -> Option<u32> {
        self.ids.get(id)
    }

    /// The rank of `id`, which was met.
    pub(super) fn rank(&self, id: &ObjectId) -> Result<u32, WalkError> {
        self.ids
            .get(id)
            .ok_or(WalkError::Invariant("an id met and not held"))
    }

    /// The id of `rank`, while history is walked.
    pub(super) fn id(&self, rank: u32) -> Result<ObjectId, WalkError> {
        self.by_rank
            .get(index(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no id"))
    }

    pub(super) fn flags(&self, rank: u32) -> Result<u16, WalkError> {
        self.flags
            .get(index(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no flags"))
    }

    fn flags_mut(&mut self, rank: u32) -> Result<&mut u16, WalkError> {
        self.flags
            .get_mut(index(rank)?)
            .ok_or(WalkError::Invariant("a rank with no flags"))
    }

    pub(super) fn set(&mut self, rank: u32, flag: u16) -> Result<(), WalkError> {
        *self.flags_mut(rank)? |= flag;

        Ok(())
    }

    pub(super) fn unset(&mut self, rank: u32, flag: u16) -> Result<(), WalkError> {
        *self.flags_mut(rank)? &= !flag;

        Ok(())
    }

    pub(super) fn set_kind(&mut self, rank: u32, kind: ObjectType) -> Result<(), WalkError> {
        let bits = match kind {
            ObjectType::Commit => 1,
            ObjectType::Tree => 2,
            ObjectType::Blob => 3,
            ObjectType::Tag => 4,
        };
        let flags = self.flags_mut(rank)?;

        *flags = (*flags & !KIND) | bits;

        Ok(())
    }

    pub(super) fn slot(&self, rank: u32) -> Result<usize, WalkError> {
        let slot = self
            .slots
            .get(index(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no slot"))?;

        index(slot)
    }

    /// Gives `rank` the slot `len`, its record's place in a vector of that length.
    pub(super) fn set_slot(&mut self, rank: u32, len: usize) -> Result<(), WalkError> {
        let slot = u32::try_from(len)
            .ok()
            .filter(|&s| s != NO_SLOT)
            .ok_or(WalkError::TooLarge { max: self.max() })?;

        *self
            .slots
            .get_mut(index(rank)?)
            .ok_or(WalkError::Invariant("a rank with no slot"))? = slot;

        Ok(())
    }

    /// Records that a tree names `id` (of rank `rank`) as a tree, or as a file. Named both
    /// ways, what is below it would go unsent or unknown: [`WalkError::FileAndTree`].
    pub(super) fn named(&mut self, id: ObjectId, rank: u32, tree: bool) -> Result<(), WalkError> {
        let (this, other) = if tree {
            (AS_TREE, AS_FILE)
        } else {
            (AS_FILE, AS_TREE)
        };

        if self.flags(rank)? & other != 0 {
            return Err(WalkError::FileAndTree { id });
        }

        self.set(rank, this)
    }

    /// Keeps what the tag `id` (of rank `rank`) names, and meets it.
    pub(super) fn record_target(
        &mut self,
        id: ObjectId,
        rank: u32,
        target: ObjectId,
    ) -> Result<(), WalkError> {
        let flags = self.flags(rank)?;

        if flags & COMMIT_READ != 0 {
            return Err(WalkError::Partial { id });
        }

        self.meet(&[target])?;

        if flags & TAG_READ != 0 {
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
    pub(super) fn target(&self, rank: u32) -> Result<ObjectId, WalkError> {
        self.targets
            .get(self.slot(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a tag read with no target"))
    }

    /// Puts into `out` each rank of `from` that has none of `skip`'s flags, each once, in the
    /// order of `from`.
    pub(super) fn once(
        &mut self,
        from: &[u32],
        skip: u16,
        out: &mut Vec<u32>,
    ) -> Result<(), WalkError> {
        self.ids.budget().reserve(out, from.len())?;

        for &r in from {
            if self.flags(r)? & (skip | MARK) == 0 {
                self.set(r, MARK)?;
                out.push(r);
            }
        }

        for &r in from {
            self.unset(r, MARK)?;
        }

        self.count(from.len())
    }

    /// As [`Graph::once`], of ids.
    pub(super) fn once_ids(
        &mut self,
        from: &[ObjectId],
        skip: u16,
        out: &mut Vec<ObjectId>,
    ) -> Result<(), WalkError> {
        self.ids.budget().reserve(out, from.len())?;

        for id in from {
            let rank = self.rank(id)?;

            if self.flags(rank)? & (skip | MARK) == 0 {
                self.set(rank, MARK)?;
                out.push(*id);
            }
        }

        for id in from {
            self.unset(self.rank(id)?, MARK)?;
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
    pub(super) fn into_parts(self) -> (IdMap, Vec<u16>, Vec<u32>, u64) {
        (self.ids, self.flags, self.slots, self.work)
    }
}

/// The trees and blobs a finished selection found the client has, in the order of the ids. It
/// borrows the selection (`'a`) and allocates nothing.
pub struct Known<'a> {
    ids: idmap::Iter<'a>,
    flags: &'a [u16],
}

impl Iterator for Known<'_> {
    type Item = ObjectId;

    fn next(&mut self) -> Option<ObjectId> {
        loop {
            let (id, rank) = self.ids.next()?;
            let known = usize::try_from(rank)
                .ok()
                .and_then(|r| self.flags.get(r))
                .is_some_and(|f| f & KNOWN != 0);

            if known {
                return Some(id);
            }
        }
    }
}

/// The type an answer gave an id; none for none.
pub(super) fn kind_of(flags: u16) -> Option<ObjectType> {
    match flags & KIND {
        1 => Some(ObjectType::Commit),
        2 => Some(ObjectType::Tree),
        3 => Some(ObjectType::Blob),
        4 => Some(ObjectType::Tag),
        _ => None,
    }
}

pub(super) fn index(n: u32) -> Result<usize, WalkError> {
    usize::try_from(n).map_err(|_| WalkError::Invariant("a number past a usize"))
}
