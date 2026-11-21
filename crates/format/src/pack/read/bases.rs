//! The bases a read holds while deltas wait on them, and the deltas filed under each, within
//! [`super::Limits::max_base_bytes`].

use super::errors::ReadError;
use super::{At, Indexed, Key, bytes_of};
use crate::object::{ObjectId, ObjectType};
use std::collections::BTreeMap;

/// A base held for the deltas that still need it.
pub(super) struct Base {
    pub(super) kind: ObjectType,
    pub(super) id: ObjectId,
    pub(super) data: Vec<u8>,
}

/// A delta, filed under the key its base is known by.
#[derive(Debug, Clone, Copy)]
pub(super) struct OnBase {
    key: Key,
    /// The delta's index in the reader's `entries`.
    pub(super) entry: u32,
    /// On the first of a key's deltas, how many of them are not resolved yet; 0 on the others.
    /// The key's one count is kept where a search for the key lands.
    pub(super) left: u32,
}

/// Every delta by the base it needs, and the bases held for them, each until its last delta is
/// done, within [`Limits::max_base_bytes`].
///
/// The deltas are one vector, sorted by key and then by where each delta is in the pack: a
/// key's deltas are side by side in the pack's order, found by a binary search, logarithmic in
/// the number of deltas whatever the keys. A delta waits for its base by being filed here: a
/// delta the second pass has looked at whose base is not held is waiting for it, and is readied
/// when its base comes to be held.
///
/// A base is held once for each key a delta names it by: an object that is the base of an
/// ofs-delta and of a ref-delta is held twice, and counted twice. A pack that names one base
/// both ways is rare, and sharing one copy would cost a reference count on every base.
pub(super) struct Bases {
    /// One for each delta of the pack: it grows with the pack, so it is reserved fallibly, once,
    /// in [`Reader::new`].
    deltas: Vec<OnBase>,
    /// The bases held. A `BTreeMap`, which the standard library cannot grow fallibly: this is
    /// the one piece of the reader's bookkeeping AGENTS.md's exception covers. It holds at most
    /// one base for each key the deltas name, so at most one for each delta, and the caller's
    /// [`Limits::max_objects`] bounds it.
    pub(super) held: BTreeMap<Key, Base>,
    bytes: usize,
    pub(super) peak: usize,
    pub(super) max: usize,
}

impl Bases {
    /// The retained base bodies and delta index. The B-tree's nodes are not counted.
    pub(super) fn bytes(&self) -> Option<usize> {
        self.deltas
            .capacity()
            .checked_mul(std::mem::size_of::<OnBase>())?
            .checked_add(self.bytes)
    }

    /// The deltas among `entries`, filed by their bases, and no base held.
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

        // An unstable sort allocates nothing; the entry makes each item distinct, so the order
        // is the same as a stable sort's.
        deltas.sort_unstable_by_key(|d| (d.key, d.entry));

        for on_one in deltas.chunk_by_mut(|a, b| a.key == b.key) {
            // At most the count of entries, a `u32`.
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

    /// Where the deltas on `key` start in `deltas`, and how many of them there are.
    fn find(&self, key: Key) -> (usize, usize) {
        let start = self.deltas.partition_point(|d| d.key < key);
        let len = self
            .deltas
            .get(start..)
            .unwrap_or_default()
            .partition_point(|d| d.key == key);

        (start, len)
    }

    /// The deltas on `key`, in the pack's order.
    pub(super) fn on(&self, key: Key) -> &[OnBase] {
        let (start, len) = self.find(key);

        self.deltas
            .get(start..)
            .and_then(|rest| rest.get(..len))
            .unwrap_or_default()
    }

    /// How many deltas on `key` are not resolved yet.
    pub(super) fn left(&self, key: Key) -> u32 {
        self.on(key).first().map_or(0, |d| d.left)
    }

    /// Whether a delta needs `key` and it is not held yet. An entry the pack holds twice is held
    /// once, and released once.
    pub(super) fn wants(&self, key: Key) -> bool {
        self.left(key) > 0 && !self.held.contains_key(&key)
    }

    /// The bytes held once `len` more are, or [`ReadError::BasesTooLarge`] `at` the entry or
    /// base they are for, if that is over the bound.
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

    /// One delta of `key` is done; the base goes once its last one is.
    pub(super) fn release(&mut self, key: Key) -> Result<(), ReadError> {
        let (start, _) = self.find(key);
        // Every delta was filed under its base's key, and each delta is resolved once.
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

    /// The first of each key's deltas that are not all resolved.
    pub(super) fn unresolved(&self) -> impl Iterator<Item = &OnBase> {
        self.deltas
            .chunk_by(|a, b| a.key == b.key)
            .filter_map(<[OnBase]>::first)
            .filter(|d| d.left > 0)
    }
}
