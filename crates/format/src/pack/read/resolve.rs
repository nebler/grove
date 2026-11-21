//! The second pass: each entry resolved, a delta against its base, one step at a time.

use super::bases::Base;
use super::errors::{ReadError, delta_error, zlib_error};
use super::{
    At, Delta, Encoding, Indexed, Key, Kind, Object, ReadStep, Reader, Step, bytes_of, copy,
};
use crate::delta;
use crate::object::{ObjectType, hash};
use crate::zlib;
use flate2::Decompress;

impl Reader {
    pub(super) fn step(
        &mut self,
        pack: &[u8],
        decoder: &mut Option<Decompress>,
    ) -> Result<ReadStep, ReadError> {
        let pack = self.pack.same(pack)?;

        loop {
            // A question not answered yet is asked again.
            if let Some(id) = self.asked {
                return Ok(ReadStep::Full(Step::NeedBase(id)));
            }

            // Phase 1, first whenever it has anything: resolve an entry whose base is held.
            if let Some(index) = self.ready.pop() {
                return self.resolve(pack, index, decoder);
            }

            // Phase 2, the second pass, in the pack's order: an entry is ready now if its base
            // is held (or it has none). Otherwise it waits for its base, filed under it since
            // `new`, and is readied when its base comes to be held.
            if let Some(e) = self.entry(self.next_entry) {
                let index = self.next_entry;

                // At most the count of entries, a `u32`.
                self.next_entry = index
                    .checked_add(1)
                    .ok_or(ReadError::Invariant("an entry past the count"))?;

                match e.base() {
                    Some(key) if !self.bases.held.contains_key(&key) => {}
                    Some(_) | None => {
                        reserve_ready(&mut self.ready, 1, At::Entry(e.offset))?;
                        self.ready.push(index);
                    }
                }

                continue;
            }

            // Phase 3 starts only once `next_entry` is past the end, so every entry of the pack
            // has been looked at: what still waits on an id the pack never made waits on a base
            // outside it. Resolving one may make another's base inside the pack, so each is
            // asked for only if it still waits, and once: at the first delta on it.
            if let Some(e) = self.entry(self.next_outside) {
                let index = self.next_outside;

                self.next_outside = index
                    .checked_add(1)
                    .ok_or(ReadError::Invariant("an entry past the count"))?;

                let named = match e.kind {
                    Kind::RefDelta(id) => Some(id),
                    Kind::Whole(..) | Kind::OfsDelta(_) => None,
                };

                if let Some(id) = named
                    && let Some(first) = self.bases.on(Key::Id(id)).first()
                    && first.entry == index
                    && self.bases.wants(Key::Id(id))
                {
                    self.asked = Some(id);
                }

                continue;
            }

            // The end: every entry looked at and every outside base asked for. A delta not
            // resolved now waits for a base that never came.
            let mut deltas = 0usize;
            let mut first = None;

            for d in self.bases.unresolved() {
                let offset = self
                    .entry(d.entry)
                    .ok_or(ReadError::Invariant("a delta filed past the entries"))?
                    .offset;

                // At most the count of entries, a `u32`.
                deltas = usize::try_from(d.left)
                    .ok()
                    .and_then(|left| deltas.checked_add(left))
                    .ok_or(ReadError::Invariant("more deltas than the address space"))?;
                // A key's first delta is its first in the pack.
                first = Some(first.map_or(offset, |first: usize| first.min(offset)));
            }

            if let Some(offset) = first {
                // The first base the caller lacked that deltas still wait for, if one does:
                // that is what the pusher left out.
                let lacked = self
                    .lacked
                    .iter()
                    .find(|&&id| self.bases.left(Key::Id(id)) > 0);

                return Err(match lacked {
                    Some(&id) => ReadError::MissingBase(id),
                    None => ReadError::Unresolved { offset, deltas },
                });
            }

            return Ok(ReadStep::Full(Step::Done(self.count)));
        }
    }

    /// The entry at `index` of `entries`, as `ready` and the deltas name it.
    fn entry(&self, index: u32) -> Option<Indexed> {
        usize::try_from(index)
            .ok()
            .and_then(|index| self.entries.get(index))
            .copied()
    }

    /// `key` has come to be held: the deltas on it that the second pass has looked at were
    /// waiting for it, and are ready now. Those it has not looked at yet will be when it does.
    /// Memory for them that cannot be had is reported `at` the entry or base that came to be
    /// held.
    pub(super) fn wake(&mut self, key: Key, at: At) -> Result<(), ReadError> {
        let on = self.bases.on(key);
        // The deltas on a key are in the pack's order, so those looked at come first.
        let waiting = on
            .get(..on.partition_point(|d| d.entry < self.next_entry))
            .unwrap_or_default();

        reserve_ready(&mut self.ready, waiting.len(), at)?;
        self.ready.extend(waiting.iter().map(|d| d.entry));

        Ok(())
    }

    /// Resolves the entry at `index`, whose base is held if it is a delta; holds what it makes
    /// if deltas will need it, and readies the deltas that were waiting for it.
    fn resolve(
        &mut self,
        pack: &[u8],
        index: u32,
        decoder: &mut Option<Decompress>,
    ) -> Result<ReadStep, ReadError> {
        let e = self
            .entry(index)
            .ok_or(ReadError::Invariant("an entry readied past the entries"))?;
        if let Kind::Whole(ObjectType::Blob, Some(id)) = e.kind
            && !self.bases.wants(Key::Offset(e.offset))
            && !self.bases.wants(Key::Id(id))
        {
            return Ok(ReadStep::WholeBlob {
                id,
                size: e.size,
                z: e.start..e.end,
            });
        }

        // The first pass found the stream within the pack, so the range is there.
        let z = pack
            .get(e.start..e.end)
            .ok_or(ReadError::Invariant("an entry's stream outside the pack"))?;
        // The first pass found the stream makes `e.size` bytes, within the per-file limit: its
        // output is allocated at once.
        let decoder = decoder.get_or_insert_with(|| Decompress::new(true));
        let inflated = zlib::inflate_sized_with(decoder, z, e.size)
            .map_err(|error| zlib_error(e.offset, error))?
            .data;
        let object = match e.kind {
            Kind::Whole(kind, id) => Object {
                id: id.unwrap_or_else(|| hash(kind, &inflated)),
                kind,
                data: inflated,
                encoding: Some(Encoding::Whole(e.start..e.end)),
            },
            Kind::OfsDelta(offset) => self.apply(e, Key::Offset(offset), &inflated)?,
            Kind::RefDelta(id) => self.apply(e, Key::Id(id), &inflated)?,
        };

        let at = At::Entry(e.offset);

        let wanted = [Key::Offset(e.offset), Key::Id(object.id)]
            .map(|key| self.bases.wants(key).then_some(key));
        let copies = wanted.iter().flatten().count();

        if copies != 0 {
            // Keep the same admission rule while the parent is still counted. Once the delta
            // is applied, the parent's bytes are no longer needed for the copies themselves.
            let len = object
                .data
                .len()
                .checked_mul(copies)
                .ok_or(ReadError::BasesTooLarge {
                    at,
                    max: self.bases.max,
                })?;
            self.bases.room_for(len, at)?;
        }

        if let Some(key) = e.base() {
            self.bases.release(key)?;
        }

        for key in wanted.into_iter().flatten() {
            let base = Base {
                kind: object.kind,
                id: object.id,
                data: copy(&object.data, Some(at))?,
            };

            self.bases.hold(key, base, at)?;
            self.wake(key, at)?;
        }

        Ok(ReadStep::Full(Step::Object(object)))
    }

    /// The object the delta `e` makes from the base held under `key`.
    fn apply(&self, e: Indexed, key: Key, delta: &[u8]) -> Result<Object, ReadError> {
        let base = self
            .bases
            .held
            .get(&key)
            .ok_or(ReadError::Invariant("a delta resolved without its base"))?;
        let data = delta::apply(&base.data, delta, self.max_object_bytes)
            .map_err(|error| delta_error(e.offset, error))?;
        let id = hash(base.kind, &data);
        // A delta that makes its own base is the same object twice: there is nothing to reuse.
        let encoding = (base.id != id).then_some(Encoding::Delta(Delta {
            base: base.id,
            size: e.size,
            z: e.start..e.end,
        }));

        Ok(Object {
            id,
            kind: base.kind,
            data,
            encoding,
        })
    }
}

/// Makes room in `ready` for `more` entries, growing it as a vector does, fallibly; memory that
/// cannot be had is reported `at` what made them ready.
fn reserve_ready(ready: &mut Vec<u32>, more: usize, at: At) -> Result<(), ReadError> {
    ready.try_reserve(more).map_err(|_| ReadError::OutOfMemory {
        size: ready
            .len()
            .checked_add(more)
            .map_or(usize::MAX, bytes_of::<u32>),
        at: Some(at),
    })
}
