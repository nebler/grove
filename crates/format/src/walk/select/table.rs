use super::super::{Budget, IdMap, Limits, WalkError, idmap};
use crate::object::{ObjectId, ObjectType};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Flags(u16);

const TYPE_BITS: u16 = 0b111;

pub(super) const COMMIT_READ: Flags = Flags(1 << 3);
pub(super) const TAG_READ: Flags = Flags(1 << 4);
pub(super) const HAD: Flags = Flags(1 << 5);
pub(super) const MET_BY_WANTS: Flags = Flags(1 << 6);
pub(super) const SENT: Flags = Flags(1 << 7);
pub(super) const KNOWN: Flags = Flags(1 << 8);
pub(super) const BORDER: Flags = Flags(1 << 9);
pub(super) const HANDED_OUT: Flags = Flags(1 << 10);
pub(super) const LISTED: Flags = Flags(1 << 11);
pub(super) const TAG_REF: Flags = Flags(1 << 12);
pub(super) const CHAIN_LINK: Flags = Flags(1 << 13);
const NAMED_AS_FILE: Flags = Flags(1 << 14);
const NAMED_AS_TREE: Flags = Flags(1 << 15);

impl Flags {
    const NONE: Self = Self(0);

    pub(super) fn has(self, flags: Self) -> bool {
        self.0 & flags.0 == flags.0
    }

    pub(super) fn has_any(self, flags: Self) -> bool {
        self.0 & flags.0 != 0
    }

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Rank(u32);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NamedAs {
    File,
    Tree,
}

const NO_SLOT: u32 = u32::MAX;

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

    pub(super) fn forget_ids(&mut self) -> Result<(), WalkError> {
        self.keep_ids = false;
        self.ids.budget().free(std::mem::take(&mut self.by_rank))
    }

    pub(super) fn get(&self, id: &ObjectId) -> Option<Rank> {
        self.ids.get(id).map(Rank)
    }

    pub(super) fn rank(&self, id: &ObjectId) -> Result<Rank, WalkError> {
        self.get(id)
            .ok_or(WalkError::Invariant("an id met and not held"))
    }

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

    fn slot(&self, rank: Rank) -> Result<usize, WalkError> {
        let slot = self
            .slots
            .get(rank.index()?)
            .copied()
            .ok_or(WalkError::Invariant("a rank with no slot"))?;

        index(slot)
    }

    fn set_slot(&mut self, rank: Rank, len: usize) -> Result<(), WalkError> {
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

    pub(super) fn commit_record_index(&self, rank: Rank) -> Result<usize, WalkError> {
        self.slot(rank)
    }

    pub(super) fn set_commit_record_index(
        &mut self,
        rank: Rank,
        index: usize,
    ) -> Result<(), WalkError> {
        self.set_slot(rank, index)
    }

    fn tag_target_index(&self, rank: Rank) -> Result<usize, WalkError> {
        self.slot(rank)
    }

    fn set_tag_target_index(&mut self, rank: Rank, index: usize) -> Result<(), WalkError> {
        self.set_slot(rank, index)
    }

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
            let at = self.tag_target_index(rank)?;

            *self
                .targets
                .get_mut(at)
                .ok_or(WalkError::Invariant("a tag with no target"))? = target;

            return Ok(());
        }

        self.set_tag_target_index(rank, self.targets.len())?;
        self.ids.budget().reserve(&mut self.targets, 1)?;
        self.targets.push(target);
        self.set(rank, TAG_READ)?;
        self.set_kind(rank, ObjectType::Tag)
    }

    pub(super) fn target(&self, rank: Rank) -> Result<ObjectId, WalkError> {
        self.targets
            .get(self.tag_target_index(rank)?)
            .copied()
            .ok_or(WalkError::Invariant("a tag read with no target"))
    }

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

    pub(super) fn into_plan_parts(self) -> PlanParts {
        PlanParts {
            ids: self.ids,
            flags: self.flags,
            slots_to_reuse_as_places: self.slots,
            work: self.work,
        }
    }
}

pub(super) struct PlanParts {
    pub(super) ids: IdMap,
    pub(super) flags: Vec<Flags>,
    pub(super) slots_to_reuse_as_places: Vec<u32>,
    pub(super) work: u64,
}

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
