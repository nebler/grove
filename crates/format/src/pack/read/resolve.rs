use super::bases::Base;
use super::errors::{ReadError, delta_error, zlib_error};
use super::{
    At, Delta, DeltaBase, Encoding, Indexed, Key, Kind, Object, ReadStep, Reader, Step, bytes_of,
    copy,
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
            if let Some(id) = self.asked {
                return Ok(ReadStep::Full(Step::NeedBase(id)));
            }

            if let Some(index) = self.ready.pop() {
                return self.resolve(pack, index, decoder);
            }

            if self.look_at_next_entry()? {
                continue;
            }

            if self.scan_next_entry_for_an_outside_base()? {
                continue;
            }

            return self.end().map(ReadStep::Full);
        }
    }

    fn look_at_next_entry(&mut self) -> Result<bool, ReadError> {
        let index = self.next_entry;
        let Some(e) = self.entry(index) else {
            return Ok(false);
        };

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

        Ok(true)
    }

    fn scan_next_entry_for_an_outside_base(&mut self) -> Result<bool, ReadError> {
        let index = self.next_outside;
        let Some(e) = self.entry(index) else {
            return Ok(false);
        };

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

        Ok(true)
    }

    fn end(&self) -> Result<Step, ReadError> {
        let mut deltas = 0usize;
        let mut first = None;

        for d in self.bases.unresolved() {
            let offset = self
                .entry(d.entry)
                .ok_or(ReadError::Invariant("a delta filed past the entries"))?
                .offset;

            deltas = usize::try_from(d.left)
                .ok()
                .and_then(|left| deltas.checked_add(left))
                .ok_or(ReadError::Invariant("more deltas than the address space"))?;
            first = Some(first.map_or(offset, |first: usize| first.min(offset)));
        }

        let Some(offset) = first else {
            return Ok(Step::Done(self.count));
        };
        let lacked = self
            .lacked
            .iter()
            .find(|&&id| self.bases.left(Key::Id(id)) > 0);

        Err(match lacked {
            Some(&id) => ReadError::MissingBase(id),
            None => ReadError::Unresolved { offset, deltas },
        })
    }

    fn entry(&self, index: u32) -> Option<Indexed> {
        usize::try_from(index)
            .ok()
            .and_then(|index| self.entries.get(index))
            .copied()
    }

    pub(super) fn ready_the_deltas_already_looked_at(
        &mut self,
        key: Key,
        at: At,
    ) -> Result<(), ReadError> {
        let on = self.bases.on(key);
        let looked_at = on
            .get(..on.partition_point(|d| d.entry < self.next_entry))
            .unwrap_or_default();

        reserve_ready(&mut self.ready, looked_at.len(), at)?;
        self.ready.extend(looked_at.iter().map(|d| d.entry));

        Ok(())
    }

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
                entry: e.offset..e.end,
            });
        }

        let z = pack
            .get(e.start..e.end)
            .ok_or(ReadError::Invariant("an entry's stream outside the pack"))?;
        let decoder = decoder.get_or_insert_with(|| Decompress::new(true));
        let inflated = zlib::inflate_sized_with(decoder, z, e.size)
            .map_err(|error| zlib_error(e.offset, error))?
            .data;
        let (object, base) = match e.kind {
            Kind::Whole(kind, id) => (
                Object {
                    id: id.unwrap_or_else(|| hash(kind, &inflated)),
                    kind,
                    data: inflated,
                    encoding: Some(Encoding::Whole(e.start..e.end)),
                },
                None,
            ),
            Kind::OfsDelta(offset) => self.apply(e, Key::Offset(offset), &inflated)?,
            Kind::RefDelta(id) => self.apply(e, Key::Id(id), &inflated)?,
        };

        let at = At::Entry(e.offset);

        let wanted = [Key::Offset(e.offset), Key::Id(object.id)]
            .map(|key| self.bases.wants(key).then_some(key));
        let copies = wanted.iter().flatten().count();

        self.room_for_copies_while_its_base_is_still_held(&object, copies, at)?;

        if let Some(key) = e.base() {
            self.bases.release(key)?;
        }

        for key in wanted.into_iter().flatten() {
            let held = Base {
                kind: object.kind,
                id: object.id,
                data: copy(&object.data, Some(at))?,
                entry: Some(e.offset),
            };

            self.bases.hold(key, held, at)?;
            self.ready_the_deltas_already_looked_at(key, at)?;
        }

        Ok(ReadStep::Resolved {
            object,
            entry: e.offset..e.end,
            base,
        })
    }

    fn room_for_copies_while_its_base_is_still_held(
        &self,
        object: &Object,
        copies: usize,
        at: At,
    ) -> Result<(), ReadError> {
        if copies == 0 {
            return Ok(());
        }

        let len = object
            .data
            .len()
            .checked_mul(copies)
            .ok_or(ReadError::BasesTooLarge {
                at,
                max: self.bases.max,
            })?;

        self.bases.room_for(len, at).map(|_| ())
    }

    fn apply(
        &self,
        e: Indexed,
        key: Key,
        delta: &[u8],
    ) -> Result<(Object, Option<DeltaBase>), ReadError> {
        let base = self
            .bases
            .held
            .get(&key)
            .ok_or(ReadError::Invariant("a delta resolved without its base"))?;
        let data = delta::apply(&base.data, delta, self.max_object_bytes)
            .map_err(|error| delta_error(e.offset, error))?;
        let id = hash(base.kind, &data);
        let makes_its_own_base = base.id == id;
        let encoding = (!makes_its_own_base).then_some(Encoding::Delta(Delta {
            base: base.id,
            size: e.size,
            z: e.start..e.end,
        }));

        let stored_base = match (key, base.entry) {
            (Key::Offset(offset), _) | (Key::Id(_), Some(offset)) => DeltaBase::At(offset),
            (Key::Id(id), None) => DeltaBase::Id(id),
        };

        Ok((
            Object {
                id,
                kind: base.kind,
                data,
                encoding,
            },
            Some(stored_base),
        ))
    }
}

fn reserve_ready(ready: &mut Vec<u32>, more: usize, at: At) -> Result<(), ReadError> {
    ready.try_reserve(more).map_err(|_| ReadError::OutOfMemory {
        size: ready
            .len()
            .checked_add(more)
            .map_or(usize::MAX, bytes_of::<u32>),
        at: Some(at),
    })
}
