use super::{Budget, Limits, WalkError, bytes_of};
use crate::object::ObjectId;
use std::cmp::Ordering;

const MAX_RUNS: usize = (u32::BITS / RATIO.ilog2()) as usize + 1;

const RATIO: usize = 4;

const MAX_FANOUT_BITS: u32 = 16;

const IDS_PER_PLACE_BITS: u32 = 3;
const MIN_FANOUT_BITS: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Slot {
    id: ObjectId,
    value: u32,
}

const EMPTY: Slot = Slot {
    id: ObjectId::ZERO,
    value: 0,
};

struct Run {
    slots: Vec<Slot>,
    fanout: Vec<u32>,
    bits: u32,
}

impl Run {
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

fn fanout_bits(len: usize) -> u32 {
    len.checked_ilog2()
        .and_then(|log| log.checked_sub(IDS_PER_PLACE_BITS))
        .filter(|&bits| bits >= MIN_FANOUT_BITS)
        .map_or(0, |bits| bits.min(MAX_FANOUT_BITS))
}

fn prefix(id: &ObjectId, bits: u32) -> u32 {
    let [a, b, c, d, ..] = id.0;

    32u32
        .checked_sub(bits)
        .and_then(|shift| u32::from_be_bytes([a, b, c, d]).checked_shr(shift))
        .unwrap_or(0)
}

fn places(bits: u32) -> Result<usize, WalkError> {
    if bits == 0 {
        return Ok(0);
    }

    1usize
        .checked_shl(bits)
        .and_then(|n| n.checked_add(1))
        .ok_or(WalkError::Invariant("a fan-out table past 2^16 places"))
}

fn growth<T>(capacity: usize, len: usize) -> Result<usize, WalkError> {
    let more = len
        .max(capacity)
        .checked_sub(capacity)
        .ok_or(WalkError::Invariant("a growth below nothing"))?;

    bytes_of::<T>(more)
}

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

fn reserve_fanout(budget: &mut Budget, run: &mut Run, len: usize) -> Result<u32, WalkError> {
    let bits = fanout_bits(len);
    let places = places(bits)?;
    if let Some(more) = places.checked_sub(run.fanout.len()) {
        budget.reserve_exact(&mut run.fanout, more)?;
    }

    Ok(bits)
}

pub struct IdMap {
    runs: Vec<Run>,
    len: usize,
    budget: Budget,
    batch: Vec<Slot>,
    fresh: Vec<ObjectId>,
}

impl IdMap {
    pub fn new(limits: Limits) -> Self {
        Self {
            runs: Vec::new(),
            len: 0,
            budget: Budget::new(limits),
            batch: Vec::new(),
            fresh: Vec::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn bytes(&self) -> usize {
        self.budget.held()
    }

    pub fn get(&self, id: &ObjectId) -> Option<u32> {
        find(&self.runs, id)
    }

    pub fn contains(&self, id: &ObjectId) -> bool {
        self.get(id).is_some()
    }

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

    fn add(&mut self, ids: &[ObjectId]) -> Result<(), WalkError> {
        let too_large = WalkError::TooLarge {
            max: self.budget.max(),
        };

        self.batch_the_new_ids_with_their_first_place_in(ids)?;

        let added = self.batch.len();

        if added == 0 {
            return Ok(());
        }

        let after = self
            .len
            .checked_add(added)
            .filter(|&n| u32::try_from(n).is_ok())
            .ok_or(too_large)?;
        let first = u32::try_from(self.len).map_err(|_| too_large)?;

        if self.runs.len() >= MAX_RUNS {
            return Err(WalkError::Invariant("more runs than ids could fill"));
        }

        let lengths = run_lengths_after_merges(&self.runs, added)?;
        let within = self
            .planned(&lengths, added)?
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
        let room = self.reserve_room_for_the_merges(&lengths, &mut run, added);

        if let Err(e) = room {
            return Err(self.budget.free_run(run).err().unwrap_or(e));
        }

        self.number_the_batch_in_the_order_given(first)?;
        self.batch.sort_unstable_by_key(|s| s.id);
        run.slots.extend_from_slice(&self.batch);
        run.index(fanout_bits(added))?;
        self.runs.push(run);
        self.len = after;
        self.merge()
    }

    fn batch_the_new_ids_with_their_first_place_in(
        &mut self,
        ids: &[ObjectId],
    ) -> Result<(), WalkError> {
        let too_large = WalkError::TooLarge {
            max: self.budget.max(),
        };

        self.budget.reserve(&mut self.batch, ids.len())?;

        for (at, &id) in ids.iter().enumerate() {
            let place_given = u32::try_from(at).map_err(|_| too_large)?;

            self.batch.push(Slot {
                id,
                value: place_given,
            });
        }

        self.batch
            .sort_unstable_by(|a, b| a.id.cmp(&b.id).then(a.value.cmp(&b.value)));
        self.batch.dedup_by(|later, first| later.id == first.id);

        let runs = &self.runs;

        self.batch.retain(|s| find(runs, &s.id).is_none());

        Ok(())
    }

    fn number_the_batch_in_the_order_given(&mut self, first: u32) -> Result<(), WalkError> {
        self.batch.sort_unstable_by_key(|s| s.value);

        let mut number = first;

        for s in &mut self.batch {
            s.value = number;
            self.fresh.push(s.id);
            number = number
                .checked_add(1)
                .ok_or(WalkError::Invariant("a number past what was checked"))?;
        }

        Ok(())
    }

    fn planned(&self, lengths: &[usize; MAX_RUNS], added: usize) -> Result<usize, WalkError> {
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

        for (r, &len) in self.runs.iter().chain([&none]).zip(lengths) {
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

    fn reserve_room_for_the_merges(
        &mut self,
        lengths: &[usize; MAX_RUNS],
        run: &mut Run,
        added: usize,
    ) -> Result<(), WalkError> {
        {
            let mut runs = self.runs.iter_mut().chain([&mut *run]);

            for (r, &len) in (&mut runs).zip(lengths) {
                let len = len.max(r.slots.len());
                let more = len
                    .checked_sub(r.slots.len())
                    .ok_or(WalkError::Invariant("a run's room below its length"))?;

                self.budget.reserve_exact(&mut r.slots, more)?;
                reserve_fanout(&mut self.budget, r, len)?;
            }

            if runs.next().is_some() {
                return Err(WalkError::Invariant("a run with no place in the plan"));
            }
        }

        self.budget.reserve_exact(&mut self.runs, 1)?;
        self.budget.reserve(&mut self.fresh, added)
    }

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

    pub(crate) fn budget(&mut self) -> &mut Budget {
        &mut self.budget
    }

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

    pub fn iter(&self) -> Iter<'_> {
        Iter {
            runs: &self.runs,
            at: [0; MAX_RUNS],
        }
    }
}

impl Budget {
    fn free_run(&mut self, run: Run) -> Result<(), WalkError> {
        self.free(run.slots)?;
        self.free(run.fanout)
    }
}

fn run_lengths_after_merges(runs: &[Run], added: usize) -> Result<[usize; MAX_RUNS], WalkError> {
    let broken = WalkError::Invariant("more runs than ids could fill");
    let mut lengths = [0; MAX_RUNS];
    let mut merged_len = added;
    let mut merged_into = runs.len();

    *lengths.get_mut(merged_into).ok_or(broken)? = added;

    for (i, run) in runs.iter().enumerate().rev() {
        let len = run.slots.len();
        let close = merged_len.checked_mul(RATIO).is_none_or(|n| len <= n);

        if !close {
            break;
        }

        merged_len = merged_len.checked_add(len).ok_or(broken)?;

        if len >= *lengths.get(merged_into).ok_or(broken)? {
            merged_into = i;
        }

        *lengths.get_mut(merged_into).ok_or(broken)? = merged_len;
    }

    Ok(lengths)
}

fn find(runs: &[Run], id: &ObjectId) -> Option<u32> {
    runs.iter().find_map(|run| run.find(id))
}

fn merge_into(budget: &mut Budget, big: &mut Run, small: &mut Run) -> Result<(), WalkError> {
    let broken = WalkError::Invariant("a merge out of its room");
    let filled = big.slots.len();
    let total = filled.checked_add(small.slots.len()).ok_or(broken)?;
    budget.reserve_exact(&mut big.slots, small.slots.len())?;

    let bits = reserve_fanout(budget, big, total)?;

    let slots = &mut big.slots;

    slots.resize(total, EMPTY);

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

pub struct Iter<'a> {
    runs: &'a [Run],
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

        *at = at.checked_add(1)?;

        Some((slot.id, slot.value))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros)]

    use super::*;

    #[test]
    fn seventeen_runs_hold_every_id_a_u32_numbers_when_each_run_is_over_four_times_the_next() {
        assert_eq!((RATIO, MAX_RUNS), (4, 17));
    }
}
