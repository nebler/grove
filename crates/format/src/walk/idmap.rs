//! A map from ids to the order they were first inserted in, kept as a few sorted runs.
//!
//! Each run is a vector of (id, number) sorted by id, and no id is in two runs. A batch of
//! ids is sorted, the ids already held are dropped from it, and what is left becomes a new
//! run. Then, while the last run is at least a quarter of the one before it, the two merge,
//! the smaller into the larger's spare room from the back, so a merge needs room for the
//! smaller run only. So each run is over four times the next, and a million ids are in at
//! most ten runs.
//!
//! A run of more than a few dozen ids has a fan-out table, as git's pack index does: for each
//! value of the ids' first bits, where in the run the ids that start with it begin. A lookup
//! reads the table, then searches only the ids with its first bits: a few, for ids spread as
//! SHA-1s are. Ids ground to share their first bits all land in one stretch, whose search is
//! the binary search of the whole run there would be without the table.
//!
//! Each slot takes 24 bytes, and vector capacity is reserved fallibly and counted against the
//! walk's limit. Lookup costs at most a binary search per run regardless of id distribution.
//! It does not depend on the random key that protects the standard HashMap from hash flooding.
//! The standard B-tree does not offer fallible growth. Insertion moves O(log n) slots per id,
//! amortized.

use super::{Budget, Limits, WalkError, bytes_of};
use crate::object::ObjectId;
use std::cmp::Ordering;

/// The most runs there can be. Each run is over four times the next once a batch is merged,
/// so 17 runs would need over 4^16 = 2^32 ids in the first, more than a `u32` numbers; 16 runs
/// and the new batch's are at most 17.
const MAX_RUNS: usize = 17;

/// A run merges into the one before it when that one is at most this many times its size.
const RATIO: usize = 4;

/// A run's fan-out table has a place for every value of the first `bits` bits of an id, where
/// 2^bits is about an eighth of the run's ids, and at most 2^16 places (256 KiB). A run of
/// fewer than 64 ids has none.
const MAX_FANOUT_BITS: u32 = 16;

/// A run's fan-out table has a place for each eight ids, and so at least eight places.
const IDS_PER_PLACE_BITS: u32 = 3;
const MIN_FANOUT_BITS: u32 = 3;

/// An id and the number the map keeps with it: 24 bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Slot {
    id: ObjectId,
    value: u32,
}

/// What a slot in a merge's room holds before it is written.
const EMPTY: Slot = Slot {
    id: ObjectId::ZERO,
    value: 0,
};

/// One sorted run and its fan-out table.
struct Run {
    slots: Vec<Slot>,
    /// `fanout[p]` is where the ids whose first `bits` bits are `p` start; one more place at
    /// the end holds the run's length. Empty where `bits` is 0.
    fanout: Vec<u32>,
    bits: u32,
}

impl Run {
    /// The number kept with `id`, if the run holds it.
    fn find(&self, id: &ObjectId) -> Option<u32> {
        let stretch = if self.bits == 0 {
            &self.slots[..]
        } else {
            let p = usize::try_from(prefix(id, self.bits)).ok()?;
            let start = usize::try_from(*self.fanout.get(p)?).ok()?;
            let end = usize::try_from(*self.fanout.get(p.checked_add(1)?)?).ok()?;

            self.slots.get(start..end)?
        };
        let at = stretch.binary_search_by(|s| s.id.cmp(id)).ok()?;

        stretch.get(at).map(|s| s.value)
    }

    /// Writes the fan-out table by the first `bits` bits for the run as it is, in the room
    /// `reserve_fanout` made.
    fn index(&mut self, bits: u32) -> Result<(), WalkError> {
        let broken = WalkError::Invariant("a fan-out table out of its room");

        self.bits = bits;
        self.fanout.clear();

        if self.bits == 0 {
            return Ok(());
        }

        let places = 1usize.checked_shl(self.bits).ok_or(broken)?;
        let mut at = 0usize;

        if self.fanout.capacity() <= places {
            return Err(broken);
        }

        for p in 0..places {
            // Past every id that starts below `p`.
            while self
                .slots
                .get(at)
                .is_some_and(|s| usize::try_from(prefix(&s.id, self.bits)).is_ok_and(|q| q < p))
            {
                at = at.checked_add(1).ok_or(broken)?;
            }

            self.fanout.push(u32::try_from(at).map_err(|_| broken)?);
        }

        self.fanout
            .push(u32::try_from(self.slots.len()).map_err(|_| broken)?);

        Ok(())
    }
}

/// How many first bits a run of `len` ids is indexed by: 0 for no table.
fn fanout_bits(len: usize) -> u32 {
    len.checked_ilog2()
        .and_then(|log| log.checked_sub(IDS_PER_PLACE_BITS))
        .filter(|&bits| bits >= MIN_FANOUT_BITS)
        .map_or(0, |bits| bits.min(MAX_FANOUT_BITS))
}

/// The first `bits` bits of `id`, `bits` from 1 to 16.
fn prefix(id: &ObjectId, bits: u32) -> u32 {
    let [a, b, c, d, ..] = id.0;

    32u32
        .checked_sub(bits)
        .and_then(|shift| u32::from_be_bytes([a, b, c, d]).checked_shr(shift))
        .unwrap_or(0)
}

/// The places of a fan-out table by `bits` first bits, the one at the end included: 0 for
/// none.
fn places(bits: u32) -> Result<usize, WalkError> {
    if bits == 0 {
        return Ok(0);
    }

    1usize
        .checked_shl(bits)
        .and_then(|n| n.checked_add(1))
        .ok_or(WalkError::Invariant("a fan-out table past 2^16 places"))
}

/// The bytes a vector of `T` with room for `capacity` grows by to have room for `len`: none
/// where it has the room.
fn growth<T>(capacity: usize, len: usize) -> Result<usize, WalkError> {
    let more = len
        .max(capacity)
        .checked_sub(capacity)
        .ok_or(WalkError::Invariant("a growth below nothing"))?;

    bytes_of::<T>(more)
}

/// Gives back the room scratch vector `v` grew past `room` by, by freeing it and having its old
/// room again; its contents are not needed. Where the host has no memory for the old room, it
/// stays empty, holding less than before.
fn give_back<T>(budget: &mut Budget, v: &mut Vec<T>, room: usize) -> Result<(), WalkError> {
    if v.capacity() <= room {
        return Ok(());
    }

    budget.free(std::mem::take(v))?;

    match budget.reserve_exact(v, room) {
        Ok(()) | Err(WalkError::OutOfMemory { .. }) => Ok(()),
        Err(e) => Err(e),
    }
}

/// Room in `run`'s table for a run of `len` ids, before anything else changes, so a refusal
/// leaves the run as it was; and the bits that table is by.
fn reserve_fanout(budget: &mut Budget, run: &mut Run, len: usize) -> Result<u32, WalkError> {
    let bits = fanout_bits(len);
    let places = places(bits)?;
    // The old table stays in use until the new one is written over it.
    if let Some(more) = places.checked_sub(run.fanout.len()) {
        budget.reserve_exact(&mut run.fanout, more)?;
    }

    Ok(bits)
}

/// A set of ids, each with the number of ids inserted before it: 0 for the first, 1 for the
/// next. A walk numbers what it meets this way, so an id's number is also its place in the
/// order it was met.
///
/// It owns everything it holds, and counts every byte against its [`Limits`]: an insert that
/// would go past them is refused, and the map keeps what it held before.
pub struct IdMap {
    /// The runs, largest first.
    runs: Vec<Run>,
    len: usize,
    budget: Budget,
    /// A batch being sorted; kept between inserts for its room.
    batch: Vec<Slot>,
    /// The ids the last insert added, in the order they were first given.
    fresh: Vec<ObjectId>,
}

impl IdMap {
    /// An empty map, which may hold at most `limits.max_bytes` bytes between calls (see
    /// [`Limits`]).
    pub fn new(limits: Limits) -> Self {
        Self {
            runs: Vec::new(),
            len: 0,
            budget: Budget::new(limits),
            batch: Vec::new(),
            fresh: Vec::new(),
        }
    }

    /// How many ids it holds.
    pub fn len(&self) -> usize {
        self.len
    }

    /// Whether it holds none.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The bytes it holds, as counted against its limit: its runs, their tables and its
    /// scratch space (and, in a walk, the walk's own vectors).
    pub fn bytes(&self) -> usize {
        self.budget.held()
    }

    /// The number kept with `id`, if the map holds it.
    pub fn get(&self, id: &ObjectId) -> Option<u32> {
        find(&self.runs, id)
    }

    /// Whether the map holds `id`.
    pub fn contains(&self, id: &ObjectId) -> bool {
        self.get(id).is_some()
    }

    /// Adds the ids of `ids` it does not hold yet, and returns them in the order they first
    /// come in `ids`, each once. The first gets the number [`IdMap::len`] had before the call,
    /// the next one more. The slice borrows from the map until it is next changed.
    ///
    /// # Errors
    ///
    /// [`WalkError::TooLarge`] if holding them would pass the limit, and
    /// [`WalkError::OutOfMemory`] if the host has no memory for them. Either way the map holds
    /// the ids it held before. After [`WalkError::TooLarge`] it holds the bytes it held before
    /// too: the limit is checked for the whole insert before anything but the batch grows, and
    /// the batch's new room is given back, by freeing it and having its old room again. The
    /// one exception: where the host has no memory for that old room, the batch is left empty,
    /// and the map holds fewer bytes than before, never more. After
    /// [`WalkError::OutOfMemory`] room the host gave a run before it refused stays with the
    /// run, counted, for a later merge.
    pub fn insert(&mut self, ids: &[ObjectId]) -> Result<&[ObjectId], WalkError> {
        let batch_room = self.batch.capacity();
        let fresh_room = self.fresh.capacity();

        self.fresh.clear();
        self.batch.clear();

        let added = self.add(ids);

        if let Err(e) = added {
            let given_back = give_back(&mut self.budget, &mut self.batch, batch_room)
                .and_then(|()| give_back(&mut self.budget, &mut self.fresh, fresh_room));

            self.fresh.clear();

            return Err(given_back.err().unwrap_or(e));
        }

        Ok(&self.fresh)
    }

    /// The insert's work: on success the ids added are in `fresh`.
    fn add(&mut self, ids: &[ObjectId]) -> Result<(), WalkError> {
        let too_large = WalkError::TooLarge {
            max: self.budget.max(),
        };

        self.budget.reserve(&mut self.batch, ids.len())?;

        for (at, &id) in ids.iter().enumerate() {
            let value = u32::try_from(at).map_err(|_| too_large)?;

            self.batch.push(Slot { id, value });
        }

        // By id, and the first of each id first, which the dedup keeps.
        self.batch
            .sort_unstable_by(|a, b| a.id.cmp(&b.id).then(a.value.cmp(&b.value)));
        self.batch.dedup_by(|later, first| later.id == first.id);

        let runs = &self.runs;

        self.batch.retain(|s| find(runs, &s.id).is_none());

        let added = self.batch.len();

        if added == 0 {
            return Ok(());
        }

        // Numbered from `len`, and each must fit a u32.
        let after = self
            .len
            .checked_add(added)
            .filter(|&n| u32::try_from(n).is_ok())
            .ok_or(too_large)?;
        let first = u32::try_from(self.len).map_err(|_| too_large)?;

        if self.runs.len() >= MAX_RUNS {
            return Err(WalkError::Invariant("more runs than ids could fill"));
        }

        // Every allocation before any change, the merges' too, so a refusal changes no id
        // held; and the limit checked for all of them first, so a refusal grows nothing.
        let need = cascade(&self.runs, added)?;
        let within = self
            .planned(&need, added)?
            .checked_add(self.budget.held())
            .is_some_and(|held| held <= self.budget.max());

        if !within {
            return Err(too_large);
        }

        let mut run = Run {
            slots: Vec::new(),
            fanout: Vec::new(),
            bits: 0,
        };
        let room = self.reserve_cascade(&need, &mut run, added);

        if let Err(e) = room {
            return Err(self.budget.free_run(run).err().unwrap_or(e));
        }

        // In the order first given, to number them and to hand them back.
        self.batch.sort_unstable_by_key(|s| s.value);

        let mut value = first;

        for s in &mut self.batch {
            s.value = value;
            self.fresh.push(s.id);
            // At most `after`, which fits a u32.
            value = value
                .checked_add(1)
                .ok_or(WalkError::Invariant("a number past what was checked"))?;
        }

        self.batch.sort_unstable_by_key(|s| s.id);
        run.slots.extend_from_slice(&self.batch);
        run.index(fanout_bits(added))?;
        self.runs.push(run);
        self.len = after;
        // Only a broken invariant fails here: the room was had above.
        self.merge()
    }

    /// The bytes [`IdMap::reserve_cascade`] must have at least, beyond what is held, for the
    /// plan `need` and `added` more ids.
    fn planned(&self, need: &[usize; MAX_RUNS], added: usize) -> Result<usize, WalkError> {
        let past = WalkError::TooLarge {
            max: self.budget.max(),
        };
        let none = Run {
            slots: Vec::new(),
            fanout: Vec::new(),
            bits: 0,
        };
        let runs_len = self.runs.len().checked_add(1).ok_or(past)?;
        let mut bytes = growth::<Run>(self.runs.capacity(), runs_len)?
            .checked_add(growth::<ObjectId>(self.fresh.capacity(), added)?)
            .ok_or(past)?;

        for (r, &len) in self.runs.iter().chain([&none]).zip(need) {
            let len = len.max(r.slots.len());
            let slots = growth::<Slot>(r.slots.capacity(), len)?;
            let fanout = growth::<u32>(r.fanout.capacity(), places(fanout_bits(len))?)?;

            bytes = bytes
                .checked_add(slots)
                .and_then(|b| b.checked_add(fanout))
                .ok_or(past)?;
        }

        Ok(bytes)
    }

    /// Reserves the room `need` says (see [`cascade`]) in the runs, in `run`, the new one, and
    /// in the map's own vectors for `added` more ids: what has a final length first, the list
    /// of fresh ids last, so its doubling takes only room the plan left.
    fn reserve_cascade(
        &mut self,
        need: &[usize; MAX_RUNS],
        run: &mut Run,
        added: usize,
    ) -> Result<(), WalkError> {
        {
            let mut runs = self.runs.iter_mut().chain([&mut *run]);

            for (r, &len) in (&mut runs).zip(need) {
                let len = len.max(r.slots.len());
                let more = len
                    .checked_sub(r.slots.len())
                    .ok_or(WalkError::Invariant("a run's room below its length"))?;

                self.budget.reserve_exact(&mut r.slots, more)?;
                reserve_fanout(&mut self.budget, r, len)?;
            }

            // `need` has a place for each run and the new one.
            if runs.next().is_some() {
                return Err(WalkError::Invariant("a run with no place in the plan"));
            }
        }

        self.budget.reserve_exact(&mut self.runs, 1)?;
        self.budget.reserve(&mut self.fresh, added)
    }

    /// Merges the last run into the one before it while it is at least a quarter of its
    /// size. A merge that cannot be had leaves both runs as they were: the map holds the same
    /// ids, only in one run more.
    fn merge(&mut self) -> Result<(), WalkError> {
        while let [.., before, last] = self.runs.as_mut_slice() {
            let close = last
                .slots
                .len()
                .checked_mul(RATIO)
                .is_none_or(|n| before.slots.len() <= n);

            if !close {
                return Ok(());
            }

            // The smaller into the larger, which then takes the earlier place.
            if before.slots.len() >= last.slots.len() {
                merge_into(&mut self.budget, before, last)?;
            } else {
                merge_into(&mut self.budget, last, before)?;
                std::mem::swap(before, last);
            }

            let emptied = self
                .runs
                .pop()
                .ok_or(WalkError::Invariant("a merged run gone"))?;

            self.budget.free_run(emptied)?;
        }

        Ok(())
    }

    /// What the map counts its bytes in, for a walk to count its other vectors in too: so
    /// one limit holds for all a walk holds.
    pub(crate) fn budget(&mut self) -> &mut Budget {
        &mut self.budget
    }

    /// Frees the map and returns what it counted in, still counting whatever else a walk grew
    /// through it: for a walk that keeps its other vectors after it no longer needs the ids.
    pub(crate) fn into_budget(self) -> Result<Budget, WalkError> {
        let Self {
            runs,
            mut budget,
            batch,
            fresh,
            ..
        } = self;
        let mut runs = runs;

        while let Some(run) = runs.pop() {
            budget.free_run(run)?;
        }

        budget.free(runs)?;
        budget.free(batch)?;
        budget.free(fresh)?;

        Ok(budget)
    }

    /// Counts again only what the map itself holds, forgetting whatever else a walk grew
    /// through its budget: for a walk that drops the rest and counts what it keeps
    /// ([`Budget::count`]).
    pub(crate) fn recount(&mut self) -> Result<(), WalkError> {
        self.budget.held = 0;

        for run in &self.runs {
            self.budget.count(&run.slots)?;
            self.budget.count(&run.fanout)?;
        }

        self.budget.count(&self.runs)?;
        self.budget.count(&self.batch)?;
        self.budget.count(&self.fresh)
    }

    /// Every id it holds with its number, in the order of the ids.
    pub fn iter(&self) -> Iter<'_> {
        Iter {
            runs: &self.runs,
            at: [0; MAX_RUNS],
        }
    }
}

impl Budget {
    /// Frees `run` and what it held.
    fn free_run(&mut self, run: Run) -> Result<(), WalkError> {
        self.free(run.slots)?;
        self.free(run.fanout)
    }
}

/// The length each run will have once a new run of `added` ids is pushed after `runs` and the
/// merges it sets off are done, in the place of each run and then the new one's; 0 for a run
/// no merge grows. It follows [`IdMap::merge`], which merges the smaller of the last two into
/// the larger's vector.
fn cascade(runs: &[Run], added: usize) -> Result<[usize; MAX_RUNS], WalkError> {
    let broken = WalkError::Invariant("more runs than ids could fill");
    let mut need = [0; MAX_RUNS];
    // The run the merges have made so far: its length, and which vector holds it.
    let mut tail = added;
    let mut holder = runs.len();

    *need.get_mut(holder).ok_or(broken)? = added;

    for (i, run) in runs.iter().enumerate().rev() {
        let len = run.slots.len();
        let close = tail.checked_mul(RATIO).is_none_or(|n| len <= n);

        if !close {
            break;
        }

        tail = tail.checked_add(len).ok_or(broken)?;

        if len >= *need.get(holder).ok_or(broken)? {
            holder = i;
        }

        *need.get_mut(holder).ok_or(broken)? = tail;
    }

    Ok(need)
}

/// The number kept with `id` in `runs`, if one holds it. The largest first: most ids are there.
fn find(runs: &[Run], id: &ObjectId) -> Option<u32> {
    runs.iter().find_map(|run| run.find(id))
}

/// Merges `small` into `big`, both sorted and with no id in common, and empties `small`. The
/// room for it and for `big`'s new table is had before anything changes.
fn merge_into(budget: &mut Budget, big: &mut Run, small: &mut Run) -> Result<(), WalkError> {
    let broken = WalkError::Invariant("a merge out of its room");
    let filled = big.slots.len();
    let total = filled.checked_add(small.slots.len()).ok_or(broken)?;
    budget.reserve_exact(&mut big.slots, small.slots.len())?;

    let bits = reserve_fanout(budget, big, total)?;

    let slots = &mut big.slots;

    // Within the room just reserved, so nothing is allocated.
    slots.resize(total, EMPTY);

    // From the back: `slots[..unplaced]` is what is left of the larger run, `slots[out..]` is
    // written, and the gap between them is as long as what is left of `small`, so a write
    // never lands on a slot not yet read.
    let mut unplaced = filled;
    let mut out = total;

    for s in small.slots.iter().rev() {
        while let Some(i) = unplaced.checked_sub(1) {
            let b = *slots.get(i).ok_or(broken)?;

            if b.id.cmp(&s.id) == Ordering::Less {
                break;
            }

            out = out.checked_sub(1).ok_or(broken)?;
            *slots.get_mut(out).ok_or(broken)? = b;
            unplaced = i;
        }

        out = out.checked_sub(1).ok_or(broken)?;
        *slots.get_mut(out).ok_or(broken)? = *s;
    }

    small.slots.clear();

    big.index(bits)
}

/// A map's ids with their numbers, in the order of the ids: a merge of its runs, which borrows
/// them (`'a`). It allocates nothing.
pub struct Iter<'a> {
    runs: &'a [Run],
    /// How far into each run it has gone.
    at: [usize; MAX_RUNS],
}

impl Iterator for Iter<'_> {
    type Item = (ObjectId, u32);

    fn next(&mut self) -> Option<(ObjectId, u32)> {
        let (slot, at) = self
            .runs
            .iter()
            .zip(&mut self.at)
            .filter_map(|(run, at)| Some((*run.slots.get(*at)?, at)))
            .min_by(|(a, _), (b, _)| a.id.cmp(&b.id))?;

        // Below the run's length, so this does not overflow.
        *at = at.checked_add(1)?;

        Some((slot.id, slot.value))
    }
}
