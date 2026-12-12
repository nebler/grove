use super::cache::{Held, Key};
use super::errors::{At, IngestError, ReadError, delta_error, no_room_for_one_more, out_of_memory};
use super::inflate::{Inflating, Sink, Taken};
use super::stream::{Base, Open, READ_BYTES, Stored, bytes_of};
use crate::delta;
use crate::object::ObjectId;
use flate2::Crc;

pub(super) struct Rebuild {
    target: u32,
    chain: Vec<u32>,
    bottom: Bottom,
    base: Option<(Key, Held)>,
    reading: Option<Reread>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Needs {
    Read { at: usize, len: usize },
    Base(ObjectId),
}

#[derive(Debug, Clone, Copy)]
enum Bottom {
    Cached,
    Whole(u32),
    Outside(ObjectId),
}

struct Reread {
    entry: u32,
    next: usize,
    end: usize,
    inflating: Inflating,
    crc: Crc,
}

impl Rebuild {
    pub(super) fn new(open: &mut Open, target: u32) -> Result<Self, ReadError> {
        let mut chain = Vec::new();
        let mut below = key_below(open, target)?;
        push(&mut chain, target)?;

        loop {
            if let Some(held) = open.cache.take(below)? {
                return Ok(Self {
                    target,
                    chain,
                    bottom: Bottom::Cached,
                    base: Some((below, held)),
                    reading: None,
                });
            }

            let bottom = match below {
                Key::Id(id) => Bottom::Outside(id),
                Key::Entry(entry) => match open.entry(entry)?.stored {
                    Stored::Whole(_) => Bottom::Whole(entry),
                    Stored::Delta { .. } => {
                        if chain.len() > open.entries.len() {
                            return Err(ReadError::Invariant("a chain of bases that loops"));
                        }

                        push(&mut chain, entry)?;
                        below = key_below(open, entry)?;
                        continue;
                    }
                },
            };

            return Ok(Self {
                target,
                chain,
                bottom,
                base: None,
                reading: None,
            });
        }
    }

    pub(super) fn bytes(&self) -> Option<usize> {
        bytes_of::<u32>(self.chain.capacity())?
            .checked_add(
                self.base
                    .as_ref()
                    .map_or(0, |(_, held)| held.data.capacity()),
            )?
            .checked_add(self.reading.as_ref().map_or(0, |r| r.inflating.bytes()))
    }

    pub(super) fn step(&mut self, open: &mut Open) -> Result<Option<Needs>, ReadError> {
        loop {
            if let Some(r) = &self.reading {
                let left = r
                    .end
                    .checked_sub(r.next)
                    .filter(|&left| left > 0)
                    .ok_or(ReadError::Invariant("a read-back past its entry"))?;

                return Ok(Some(Needs::Read {
                    at: r.next,
                    len: left.min(READ_BYTES),
                }));
            }

            match (&self.base, self.bottom) {
                (None, Bottom::Outside(id)) => return Ok(Some(Needs::Base(id))),
                (None, Bottom::Whole(entry)) => self.reread(open, entry)?,
                (None, Bottom::Cached) => {
                    return Err(ReadError::Invariant("a cached base that went missing"));
                }
                (Some(_), _) => match self.chain.pop() {
                    Some(entry) => self.reread(open, entry)?,
                    None => return Ok(None),
                },
            }
        }
    }

    fn reread(&mut self, open: &mut Open, entry: u32) -> Result<(), ReadError> {
        let e = open.entry(entry)?;
        let len = e
            .end
            .checked_sub(e.start)
            .filter(|&len| len > 0)
            .ok_or(ReadError::Invariant("an entry with no stream"))?;
        let cost = e
            .size
            .checked_add(len)
            .ok_or(ReadError::Invariant("a read-back past the address space"))?;

        open.charge(cost, At::Entry(e.at))?;
        open.counts.rereads = open
            .counts
            .rereads
            .checked_add(1)
            .ok_or(ReadError::Invariant("2^64 read-backs"))?;
        open.counts.reread_bytes = open
            .counts
            .reread_bytes
            .checked_add(len as u64)
            .ok_or(ReadError::Invariant("2^64 bytes read back"))?;
        let mut data = Vec::new();

        data.try_reserve_exact(e.size)
            .map_err(|_| out_of_memory::<u8>(e.size, Some(At::Entry(e.at))))?;
        self.reading = Some(Reread {
            entry,
            next: e.start,
            end: e.end,
            inflating: Inflating::new(&mut open.z, Sink::Keep(data), e.size),
            crc: Crc::new(),
        });

        Ok(())
    }

    pub(super) fn read(&mut self, open: &mut Open, bytes: &[u8]) -> Result<(), ReadError> {
        let r = self
            .reading
            .as_mut()
            .ok_or(ReadError::Invariant("a read with nothing being read back"))?;
        let e = open.entry(r.entry)?;
        let changed = ReadError::ReadBackChanged { offset: e.at };

        r.crc.update(bytes);
        r.next = r
            .next
            .checked_add(bytes.len())
            .filter(|&next| next <= r.end)
            .ok_or(changed)?;

        let taken = r.inflating.take(&mut open.z, bytes).map_err(|_| changed)?;

        match taken {
            Taken::More if r.next < r.end => return Ok(()),
            Taken::Ended { used }
                if used == bytes.len() && r.next == r.end && r.crc.sum() == e.crc => {}
            Taken::More | Taken::Ended { .. } => return Err(changed),
        }

        let Some(Reread {
            entry, inflating, ..
        }) = self.reading.take()
        else {
            return Err(ReadError::Invariant("a read-back that went missing"));
        };
        let Sink::Keep(data) = inflating.sink else {
            return Err(ReadError::Invariant("a read-back that kept nothing"));
        };

        self.built_one(open, entry, data)
    }

    fn built_one(&mut self, open: &mut Open, entry: u32, data: Vec<u8>) -> Result<(), ReadError> {
        let e = open.entry(entry)?;

        let Some((key, held)) = self.base.take() else {
            let Stored::Whole(kind) = e.stored else {
                return Err(ReadError::Invariant("a delta read back with no base"));
            };

            self.base = Some((Key::Entry(entry), Held { kind, data }));

            return Ok(());
        };
        let result = open.within_result_limit(e.at, &data)?;
        let made =
            delta::apply(&held.data, &data, result).map_err(|error| delta_error(e.at, error))?;
        let kind = held.kind;

        open.cache.put(key, held)?;
        self.base = Some((Key::Entry(entry), Held { kind, data: made }));

        Ok(())
    }

    pub(super) fn given(&mut self, held: Held) -> Result<(), IngestError> {
        match (&self.base, self.bottom) {
            (None, Bottom::Outside(id)) => {
                self.base = Some((Key::Id(id), held));

                Ok(())
            }
            (Some(_), _) | (None, Bottom::Cached | Bottom::Whole(_)) => {
                Err(ReadError::Invariant("a base given to a rebuild that has one").into())
            }
        }
    }

    pub(super) fn built(self) -> Result<(u32, Held), ReadError> {
        match (self.base, self.reading, self.chain.is_empty()) {
            (Some((Key::Entry(entry), held)), None, true) if entry == self.target => {
                Ok((entry, held))
            }
            (Some(_) | None, _, _) => Err(ReadError::Invariant("a rebuild handed on unfinished")),
        }
    }
}

fn push(chain: &mut Vec<u32>, entry: u32) -> Result<(), ReadError> {
    chain
        .try_reserve(1)
        .map_err(|_| no_room_for_one_more::<u32>(chain.len(), None))?;
    chain.push(entry);

    Ok(())
}

fn key_below(open: &Open, entry: u32) -> Result<Key, ReadError> {
    match open.entry(entry)?.stored {
        Stored::Delta {
            base: Base::Entry(base),
            ..
        } => {
            if open.entry(base)?.kind().is_none() {
                return Err(ReadError::Invariant("a base not yet resolved"));
            }

            Ok(Key::Entry(base))
        }
        Stored::Delta {
            base: Base::Id(id), ..
        } => Ok(Key::Id(id)),
        Stored::Whole(_) => Err(ReadError::Invariant("a whole entry rebuilt as a delta")),
    }
}
