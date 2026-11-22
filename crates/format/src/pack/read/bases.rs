use super::errors::ReadError;
use super::{At, Indexed, Key, bytes_of};
use crate::object::{ObjectId, ObjectType};
use std::collections::BTreeMap;

pub(super) struct Base {
    pub(super) kind: ObjectType,
    pub(super) id: ObjectId,
    pub(super) data: Vec<u8>,
    pub(super) entry: Option<usize>,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct OnBase {
    key: Key,
    pub(super) entry: u32,
    pub(super) left: u32,
}

pub(super) struct Bases {
    deltas: Vec<OnBase>,
    pub(super) held: BTreeMap<Key, Base>,
    bytes: usize,
    pub(super) peak: usize,
    pub(super) max: usize,
}

impl Bases {
    pub(super) fn bytes(&self) -> Option<usize> {
        self.deltas
            .capacity()
            .checked_mul(std::mem::size_of::<OnBase>())?
            .checked_add(self.bytes)
    }

    pub(super) fn new(entries: &[Indexed], max: usize) -> Result<Self, ReadError> {
        let count = entries.iter().filter(|e| e.base().is_some()).count();
        let mut deltas = Vec::new();

        deltas
            .try_reserve_exact(count)
            .map_err(|_| ReadError::OutOfMemory {
                size: bytes_of::<OnBase>(count),
                at: None,
            })?;

        for (entry, e) in (0u32..).zip(entries) {
            if let Some(key) = e.base() {
                deltas.push(OnBase {
                    key,
                    entry,
                    left: 0,
                });
            }
        }

        deltas.sort_unstable_by_key(|d| (d.key, d.entry));

        for on_one in deltas.chunk_by_mut(|a, b| a.key == b.key) {
            let len = u32::try_from(on_one.len())
                .map_err(|_| ReadError::Invariant("more deltas on a base than entries"))?;

            if let Some(first) = on_one.first_mut() {
                first.left = len;
            }
        }

        Ok(Self {
            deltas,
            held: BTreeMap::new(),
            bytes: 0,
            peak: 0,
            max,
        })
    }

    fn find(&self, key: Key) -> (usize, usize) {
        let start = self.deltas.partition_point(|d| d.key < key);
        let len = self
            .deltas
            .get(start..)
            .unwrap_or_default()
            .partition_point(|d| d.key == key);

        (start, len)
    }

    pub(super) fn on(&self, key: Key) -> &[OnBase] {
        let (start, len) = self.find(key);

        self.deltas
            .get(start..)
            .and_then(|rest| rest.get(..len))
            .unwrap_or_default()
    }

    pub(super) fn left(&self, key: Key) -> u32 {
        self.on(key).first().map_or(0, |d| d.left)
    }

    pub(super) fn wants(&self, key: Key) -> bool {
        self.left(key) > 0 && !self.held.contains_key(&key)
    }

    pub(super) fn room_for(&self, len: usize, at: At) -> Result<usize, ReadError> {
        self.bytes
            .checked_add(len)
            .filter(|&bytes| bytes <= self.max)
            .ok_or(ReadError::BasesTooLarge { at, max: self.max })
    }

    pub(super) fn hold(&mut self, key: Key, base: Base, at: At) -> Result<(), ReadError> {
        self.bytes = self.room_for(base.data.len(), at)?;
        self.peak = self.peak.max(self.bytes);
        self.held.insert(key, base);

        Ok(())
    }

    pub(super) fn release(&mut self, key: Key) -> Result<(), ReadError> {
        let (start, _) = self.find(key);
        let first = self
            .deltas
            .get_mut(start)
            .filter(|d| d.key == key)
            .ok_or(ReadError::Invariant("a delta resolved that was not filed"))?;

        first.left = first.left.checked_sub(1).ok_or(ReadError::Invariant(
            "a base released more often than deltas name it",
        ))?;

        if first.left == 0
            && let Some(base) = self.held.remove(&key)
        {
            self.bytes = self
                .bytes
                .checked_sub(base.data.len())
                .ok_or(ReadError::Invariant("a base released that was not counted"))?;
        }

        Ok(())
    }

    pub(super) fn unresolved(&self) -> impl Iterator<Item = &OnBase> {
        self.deltas
            .chunk_by(|a, b| a.key == b.key)
            .filter_map(<[OnBase]>::first)
            .filter(|d| d.left > 0)
    }
}
