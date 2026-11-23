use super::errors::ReadError;
use crate::object::{ObjectId, ObjectType};
use std::collections::BTreeMap;

pub(super) const SLOT_BYTES: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Key {
    Entry(u32),
    Id(ObjectId),
}

pub(super) struct Held {
    pub(super) kind: ObjectType,
    pub(super) data: Vec<u8>,
}

struct Slot {
    held: Held,
    used: u64,
}

pub(super) struct Cache {
    slots: BTreeMap<Key, Slot>,
    by_use: BTreeMap<u64, Key>,
    tick: u64,
    bytes: usize,
    pub(super) peak: usize,
    max: usize,
}

impl Cache {
    pub(super) fn new(max: usize) -> Self {
        Self {
            slots: BTreeMap::new(),
            by_use: BTreeMap::new(),
            tick: 0,
            bytes: 0,
            peak: 0,
            max,
        }
    }

    pub(super) fn bytes(&self) -> usize {
        self.bytes
    }

    pub(super) fn keeps(&self, len: usize) -> bool {
        cost(len).is_some_and(|cost| cost <= self.max / 2)
    }

    #[cfg(test)]
    pub(super) fn has(&self, key: Key) -> bool {
        self.slots.contains_key(&key)
    }

    pub(super) fn get(&mut self, key: Key) -> Result<Option<&Held>, ReadError> {
        let tick = self.next_tick()?;

        let Some(slot) = self.slots.get_mut(&key) else {
            return Ok(None);
        };

        self.by_use.remove(&slot.used);
        slot.used = tick;
        self.by_use.insert(tick, key);

        Ok(Some(&slot.held))
    }

    pub(super) fn take(&mut self, key: Key) -> Result<Option<Held>, ReadError> {
        let Some(slot) = self.slots.remove(&key) else {
            return Ok(None);
        };

        self.by_use.remove(&slot.used);
        self.bytes = cost(slot.held.data.len())
            .and_then(|cost| self.bytes.checked_sub(cost))
            .ok_or(ReadError::Invariant("a cached base was not counted"))?;

        Ok(Some(slot.held))
    }

    pub(super) fn put(&mut self, key: Key, held: Held) -> Result<(), ReadError> {
        let Some(cost) = cost(held.data.len()).filter(|_| self.keeps(held.data.len())) else {
            return Ok(());
        };

        if self.take(key)?.is_some() {
            return Err(ReadError::Invariant("a base was cached twice"));
        }

        while self
            .bytes
            .checked_add(cost)
            .is_none_or(|bytes| bytes > self.max)
        {
            let Some((_, oldest)) = self.by_use.first_key_value() else {
                return Err(ReadError::Invariant("a full cache that holds nothing"));
            };
            let oldest = *oldest;

            self.take(oldest)?;
        }

        let tick = self.next_tick()?;

        self.bytes = self
            .bytes
            .checked_add(cost)
            .ok_or(ReadError::Invariant("a cache past the address space"))?;
        self.peak = self.peak.max(self.bytes);
        self.by_use.insert(tick, key);
        self.slots.insert(key, Slot { held, used: tick });

        Ok(())
    }

    fn next_tick(&mut self) -> Result<u64, ReadError> {
        self.tick = self
            .tick
            .checked_add(1)
            .ok_or(ReadError::Invariant("a cache used 2^64 times"))?;

        Ok(self.tick)
    }
}

fn cost(len: usize) -> Option<usize> {
    len.checked_add(SLOT_BYTES)
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_possible_truncation,
        clippy::disallowed_macros,
        clippy::disallowed_methods,
        clippy::indexing_slicing
    )]

    use super::*;

    fn blob(len: usize) -> Held {
        Held {
            kind: ObjectType::Blob,
            data: vec![0; len],
        }
    }

    #[test]
    fn evicts_what_was_used_longest_ago_to_make_room_and_never_holds_more_than_its_bytes() {
        let mut cache = Cache::new(3 * (100 + SLOT_BYTES));

        for n in 0..3 {
            cache.put(Key::Entry(n), blob(100)).unwrap();
        }

        assert!(cache.get(Key::Entry(0)).unwrap().is_some());
        cache.put(Key::Entry(3), blob(100)).unwrap();

        let held: Vec<bool> = (0..4).map(|n| cache.has(Key::Entry(n))).collect();

        assert_eq!(held, [true, false, true, true]);
        assert_eq!((cache.bytes(), cache.peak), (3 * 228, 3 * 228));
    }

    #[test]
    fn keeps_nothing_larger_than_half_itself_and_counts_what_it_hands_back() {
        let mut cache = Cache::new(1000);

        cache
            .put(Key::Entry(0), blob(1000 / 2 - SLOT_BYTES + 1))
            .unwrap();
        cache.put(Key::Entry(1), blob(10)).unwrap();

        assert!(!cache.has(Key::Entry(0)));
        assert_eq!(
            cache.take(Key::Entry(1)).unwrap().map(|h| h.data.len()),
            Some(10)
        );
        assert_eq!(cache.bytes(), 0);
        assert!(cache.keeps(1000 / 2 - SLOT_BYTES) && !cache.keeps(1000 / 2 - SLOT_BYTES + 1));
    }
}
