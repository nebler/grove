use super::cache::{Held, Key};
use super::errors::{At, IngestError, ReadError, no_room_for_one_more, out_of_memory};
use super::rebuild::Rebuild;
use super::stream::{Asked, Base, Entry, Named, Next, Open, Out, Stored, bytes_of};
use crate::object::ObjectId;

pub(super) struct Finish {
    order: Vec<u32>,
    waiters: Vec<Waiter>,
    ready: Vec<u32>,
    cursor: usize,
    lacked: Vec<ObjectId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Waiter {
    key: Key,
    entry: u32,
    lacked: bool,
}

impl Finish {
    pub(super) fn new(open: &mut Open) -> Result<Self, ReadError> {
        open.ids.sort_unstable();

        let deferred = std::mem::take(&mut open.deferred);
        let mut waiters = Vec::new();

        waiters
            .try_reserve_exact(deferred.len())
            .map_err(|_| out_of_memory::<Waiter>(deferred.len(), None))?;

        for &entry in &deferred {
            let key = match open.entry(entry)?.stored {
                Stored::Delta {
                    base: Base::Entry(base),
                    ..
                } => Key::Entry(base),
                Stored::Delta {
                    base: Base::Id(id), ..
                } => Key::Id(id),
                Stored::Whole(_) => return Err(ReadError::Invariant("a whole entry deferred")),
            };

            waiters.push(Waiter {
                key,
                entry,
                lacked: false,
            });
        }

        waiters.sort_unstable();

        let mut finish = Self {
            order: deferred,
            waiters,
            ready: Vec::new(),
            cursor: 0,
            lacked: Vec::new(),
        };

        for at in 0..finish.waiters.len() {
            let Some(&Waiter { key, entry, .. }) = finish.waiters.get(at) else {
                continue;
            };
            let base = match key {
                Key::Entry(base) if open.entry(base)?.kind().is_some() => Some(base),
                Key::Id(id) => found(&open.ids, id),
                Key::Entry(_) => None,
            };

            if let Some(base) = base {
                open.entry_mut(entry)?.rebase(base)?;
                finish.make_ready(entry)?;
            }
        }

        finish.ready.sort_unstable_by(|a, b| b.cmp(a));

        Ok(finish)
    }

    pub(super) fn bytes(&self) -> Option<usize> {
        bytes_of::<u32>(self.order.capacity())?
            .checked_add(bytes_of::<Waiter>(self.waiters.capacity())?)?
            .checked_add(bytes_of::<u32>(self.ready.capacity())?)?
            .checked_add(bytes_of::<ObjectId>(self.lacked.capacity())?)
    }

    fn make_ready(&mut self, entry: u32) -> Result<(), ReadError> {
        self.ready
            .try_reserve(1)
            .map_err(|_| no_room_for_one_more::<u32>(self.ready.len(), None))?;
        self.ready.push(entry);

        Ok(())
    }

    fn waiting_on(&self, key: Key) -> &[Waiter] {
        let start = self.waiters.partition_point(|w| w.key < key);
        let rest = self.waiters.get(start..).unwrap_or_default();

        rest.get(..rest.partition_point(|w| w.key == key))
            .unwrap_or_default()
    }

    fn next_outside(&mut self, entries: &[Entry]) -> Result<Option<ObjectId>, ReadError> {
        while let Some(&entry) = self.order.get(self.cursor) {
            if let Some(Entry {
                stored:
                    Stored::Delta {
                        base: Base::Id(id),
                        resolved: None,
                    },
                ..
            }) = usize::try_from(entry).ok().and_then(|at| entries.get(at))
                && self
                    .waiting_on(Key::Id(*id))
                    .first()
                    .is_some_and(|w| !w.lacked)
            {
                return Ok(Some(*id));
            }

            self.cursor = self
                .cursor
                .checked_add(1)
                .ok_or(ReadError::Invariant("waiters past the address space"))?;
        }

        Ok(None)
    }

    pub(super) fn outside_from_here(&self, entries: &[Entry], most: usize) -> Vec<ObjectId> {
        let mut out = Vec::new();

        for &entry in self.order.get(self.cursor..).unwrap_or_default() {
            if out.len() >= most {
                break;
            }

            if let Some(Entry {
                stored:
                    Stored::Delta {
                        base: Base::Id(id),
                        resolved: None,
                    },
                ..
            }) = usize::try_from(entry).ok().and_then(|at| entries.get(at))
                && self
                    .waiting_on(Key::Id(*id))
                    .first()
                    .is_some_and(|w| !w.lacked && w.entry == entry)
            {
                if out.try_reserve(1).is_err() {
                    break;
                }

                out.push(*id);
            }
        }

        out
    }

    fn mark_lacked(&mut self, id: ObjectId) {
        let start = self.waiters.partition_point(|w| w.key < Key::Id(id));

        for w in self.waiters.iter_mut().skip(start) {
            if w.key != Key::Id(id) {
                break;
            }

            w.lacked = true;
        }
    }
}

fn found(ids: &[Named], id: ObjectId) -> Option<u32> {
    ids.binary_search_by(|named| named.id.cmp(&id))
        .ok()
        .and_then(|at| ids.get(at))
        .map(|named| named.entry)
}

fn unresolved(entries: &[Entry], entry: u32) -> bool {
    usize::try_from(entry)
        .ok()
        .and_then(|entry| entries.get(entry))
        .is_some_and(|e| e.kind().is_none())
}

impl Open {
    pub(super) fn run_finish(&mut self, out: &mut Out) -> Result<Next, IngestError> {
        loop {
            if out.full {
                return Ok(Next::More);
            }

            if let Some(next) = self.run_work(out)? {
                return Ok(next);
            }

            if out.full {
                return Ok(Next::More);
            }

            let finish = self
                .finish
                .as_mut()
                .ok_or(ReadError::Invariant("finishing with nothing to finish"))?;

            if let Some(entry) = finish.ready.pop() {
                if unresolved(&self.entries, entry) {
                    self.work = Some(Rebuild::new(self, entry)?);
                }

                continue;
            }

            if let Some(id) = finish.next_outside(&self.entries)? {
                self.asked = Some(Asked::FinishBase(id));

                return Ok(Next::NeedBase(id));
            }

            return self.done();
        }
    }

    pub(super) fn woke(&mut self, entry: u32, id: ObjectId) -> Result<(), IngestError> {
        let Some(finish) = self.finish.as_mut() else {
            return Ok(());
        };
        let mut woken = Vec::new();

        for key in [Key::Entry(entry), Key::Id(id)] {
            for w in finish.waiting_on(key) {
                if unresolved(&self.entries, w.entry) {
                    woken
                        .try_reserve(1)
                        .map_err(|_| no_room_for_one_more::<u32>(woken.len(), None))?;
                    woken.push(w.entry);
                }
            }
        }

        woken.sort_unstable_by(|a, b| b.cmp(a));

        for w in woken {
            self.entry_mut(w)?.rebase(entry)?;

            if let Some(finish) = self.finish.as_mut() {
                finish.make_ready(w)?;
            }
        }

        Ok(())
    }

    pub(super) fn given_to_finish(&mut self, id: ObjectId, held: Held) -> Result<(), IngestError> {
        self.cache.put(Key::Id(id), held)?;

        let Some(finish) = self.finish.as_mut() else {
            return Err(ReadError::Invariant("a base given outside the finish").into());
        };
        let mut waiting = Vec::new();

        for w in finish.waiting_on(Key::Id(id)) {
            if unresolved(&self.entries, w.entry) {
                waiting
                    .try_reserve(1)
                    .map_err(|_| no_room_for_one_more::<u32>(waiting.len(), None))?;
                waiting.push(w.entry);
            }
        }

        waiting.sort_unstable_by(|a, b| b.cmp(a));

        for entry in waiting {
            finish.make_ready(entry)?;
        }

        Ok(())
    }

    pub(super) fn lacked_by_finish(&mut self, id: ObjectId) -> Result<(), ReadError> {
        let finish = self
            .finish
            .as_mut()
            .ok_or(ReadError::Invariant("a base lacked outside the finish"))?;

        finish.lacked.try_reserve(1).map_err(|_| {
            no_room_for_one_more::<ObjectId>(finish.lacked.len(), Some(At::Base(id)))
        })?;
        finish.lacked.push(id);
        finish.mark_lacked(id);

        Ok(())
    }

    fn done(&mut self) -> Result<Next, IngestError> {
        let finish = self
            .finish
            .as_ref()
            .ok_or(ReadError::Invariant("finishing with nothing to finish"))?;
        let mut deltas = 0usize;
        let mut first: Option<usize> = None;

        for w in &finish.waiters {
            let e = self.entry(w.entry)?;

            if e.kind().is_none() {
                deltas = deltas
                    .checked_add(1)
                    .ok_or(ReadError::Invariant("more deltas than the address space"))?;
                first = Some(first.map_or(e.at, |first| first.min(e.at)));
            }
        }

        if let Some(offset) = first {
            let lacked = finish.lacked.iter().find(|&&id| {
                finish
                    .waiting_on(Key::Id(id))
                    .iter()
                    .any(|w| unresolved(&self.entries, w.entry))
            });

            return Err(match lacked {
                Some(&id) => ReadError::MissingBase(id),
                None => ReadError::Unresolved { offset, deltas },
            }
            .into());
        }

        self.ids.sort_unstable();

        match self
            .ids
            .windows(2)
            .find(|pair| pair.first().map(|n| n.id) == pair.get(1).map(|n| n.id))
        {
            Some([named, ..]) => Err(IngestError::Duplicate(named.id)),
            Some([]) | None => Ok(Next::Done(self.count)),
        }
    }
}
