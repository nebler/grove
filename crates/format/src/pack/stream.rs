use super::cache::{Cache, Held, Key};
use super::errors::{
    At, IngestError, ReadError, delta_error, no_room_for_one_more, out_of_memory, zlib_error,
};
use super::finish::Finish;
use super::head::{self, Form, LONGEST};
use super::inflate::{Inflating, Sink, Taken};
use super::rebuild::{Needs, Rebuild};
use super::{HEADER, TRAILER};
use crate::delta;
use crate::object::{ObjectId, ObjectType, hash, object_digest};
use crate::zlib::ZlibError;
use flate2::{Crc, Decompress};
use sha1::{Digest, Sha1};
use std::ops::Range;

pub(super) const READ_BYTES: usize = 256 << 10;

const MIN_ENTRY: usize = 9;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_pack_bytes: usize,
    pub max_object_bytes: usize,
    pub max_objects: u32,
    pub max_total_bytes: u64,
    pub max_base_bytes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeltaBase {
    At(usize),
    Id(ObjectId),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Ingested {
    pub id: ObjectId,
    pub size: usize,
    pub entry: Range<usize>,
    pub base: Option<DeltaBase>,
    pub content: Content,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Content {
    Blob,
    Commit(Vec<u8>),
    Tree(Vec<u8>),
    Tag(Vec<u8>),
}

impl Content {
    fn of(kind: ObjectType, data: Vec<u8>) -> Self {
        match kind {
            ObjectType::Blob => Self::Blob,
            ObjectType::Commit => Self::Commit(data),
            ObjectType::Tree => Self::Tree(data),
            ObjectType::Tag => Self::Tag(data),
        }
    }

    pub fn kind(&self) -> ObjectType {
        match self {
            Self::Blob => ObjectType::Blob,
            Self::Commit(_) => ObjectType::Commit,
            Self::Tree(_) => ObjectType::Tree,
            Self::Tag(_) => ObjectType::Tag,
        }
    }

    pub fn data(&self) -> Option<&[u8]> {
        match self {
            Self::Blob => None,
            Self::Commit(data) | Self::Tree(data) | Self::Tag(data) => Some(data),
        }
    }
}

impl Ingested {
    pub fn bytes(&self) -> Option<usize> {
        size_of::<Self>().checked_add(self.content.data().map_or(0, <[u8]>::len))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    More,
    Read { at: usize, len: usize },
    NeedBase(ObjectId),
    Done(u32),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Batch {
    pub objects: Vec<Ingested>,
    pub used: usize,
    pub next: Next,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counts {
    pub charged: u64,
    pub peak_base_bytes: usize,
    pub rereads: u64,
    pub reread_bytes: u64,
}

pub struct Stream {
    state: State,
}

#[expect(
    clippy::large_enum_variant,
    reason = "one per push; boxing it would add an allocation that aborts when it fails"
)]
enum State {
    Open(Open),
    Ended {
        end: Result<u32, IngestError>,
        counts: Counts,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Base {
    Entry(u32),
    Id(ObjectId),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Stored {
    Whole(ObjectType),
    Delta {
        base: Base,
        resolved: Option<ObjectType>,
    },
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Entry {
    pub(super) at: usize,
    pub(super) start: usize,
    pub(super) end: usize,
    pub(super) size: usize,
    pub(super) crc: u32,
    pub(super) stored: Stored,
}

impl Entry {
    pub(super) fn kind(&self) -> Option<ObjectType> {
        match self.stored {
            Stored::Whole(kind) => Some(kind),
            Stored::Delta { resolved, .. } => resolved,
        }
    }

    pub(super) fn rebase(&mut self, on: u32) -> Result<(), ReadError> {
        match &mut self.stored {
            Stored::Delta { base, .. } => {
                *base = Base::Entry(on);

                Ok(())
            }
            Stored::Whole(_) => Err(ReadError::Invariant("a whole entry given a base")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Named {
    pub(super) id: ObjectId,
    pub(super) entry: u32,
}

pub(super) enum Asked {
    ReadBack { work: Rebuild, len: usize },
    RebuildBase { work: Rebuild, id: ObjectId },
    FinishBase(ObjectId),
}

enum Part {
    Header {
        got: [u8; HEADER],
        len: usize,
    },
    Head {
        at: usize,
        got: [u8; LONGEST],
        len: usize,
    },
    Payload {
        entry: u32,
        inflating: Inflating,
        crc: Crc,
    },
    Trailer,
    End,
}

pub(super) struct Out {
    objects: Vec<Ingested>,
    bytes: usize,
    budget: usize,
    pub(super) full: bool,
}

pub(super) struct Open {
    pub(super) limits: Limits,
    pub(super) counts: Counts,
    sha: Sha1,
    fed: usize,
    tail: [u8; TRAILER],
    tail_len: usize,
    pub(super) count: u32,
    part: Part,
    pub(super) entries: Vec<Entry>,
    pub(super) ids: Vec<Named>,
    pub(super) deferred: Vec<u32>,
    pub(super) cache: Cache,
    pub(super) z: Decompress,
    held: Option<Ingested>,
    pub(super) asked: Option<Asked>,
    pub(super) work: Option<Rebuild>,
    pub(super) finish: Option<Finish>,
}

impl Stream {
    pub fn new(limits: Limits) -> Self {
        Self {
            state: State::Open(Open {
                limits,
                counts: Counts::default(),
                sha: Sha1::new(),
                fed: 0,
                tail: [0; TRAILER],
                tail_len: 0,
                count: 0,
                part: Part::Header {
                    got: [0; HEADER],
                    len: 0,
                },
                entries: Vec::new(),
                ids: Vec::new(),
                deferred: Vec::new(),
                cache: Cache::new(limits.max_base_bytes),
                z: Decompress::new(true),
                held: None,
                asked: None,
                work: None,
                finish: None,
            }),
        }
    }

    pub fn feed(&mut self, bytes: &[u8], budget: usize) -> Result<Batch, IngestError> {
        self.run(budget, |open, out| open.feed(bytes, out))
    }

    pub fn finish(&mut self, budget: usize) -> Result<Batch, IngestError> {
        self.run(budget, |open, out| open.finish(out).map(|next| (0, next)))
    }

    pub fn read(&mut self, bytes: &[u8]) -> Result<(), IngestError> {
        self.answer(ReadError::UnaskedRead, |open| open.read(bytes))
    }

    pub fn give_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), IngestError> {
        self.answer(ReadError::UnaskedBase, |open| open.give_base(kind, data))
    }

    pub fn no_base(&mut self) -> Result<(), IngestError> {
        self.answer(ReadError::UnaskedBase, Open::no_base)
    }

    pub fn next_bases(&self, most: usize) -> Vec<ObjectId> {
        match &self.state {
            State::Open(open) => open
                .finish
                .as_ref()
                .map(|finish| finish.outside_from_here(&open.entries, most))
                .unwrap_or_default(),
            State::Ended { .. } => Vec::new(),
        }
    }

    pub fn counts(&self) -> Counts {
        match &self.state {
            State::Open(open) => open.counts(),
            State::Ended { counts, .. } => *counts,
        }
    }

    pub fn bytes(&self) -> Option<usize> {
        match &self.state {
            State::Open(open) => open.bytes(),
            State::Ended { .. } => Some(0),
        }
    }

    fn run(
        &mut self,
        budget: usize,
        call: impl FnOnce(&mut Open, &mut Out) -> Result<(usize, Next), IngestError>,
    ) -> Result<Batch, IngestError> {
        let open = match &mut self.state {
            State::Open(open) => open,
            State::Ended { end, .. } => {
                return end.map(|count| Batch {
                    objects: Vec::new(),
                    used: 0,
                    next: Next::Done(count),
                });
            }
        };
        let mut out = Out {
            objects: Vec::new(),
            bytes: 0,
            budget,
            full: false,
        };

        match call(open, &mut out) {
            Ok((used, next)) => {
                if let Next::Done(count) = next {
                    self.end(Ok(count));
                }

                Ok(Batch {
                    objects: out.objects,
                    used,
                    next,
                })
            }
            Err(error) => {
                self.end(Err(error));
                Err(error)
            }
        }
    }

    fn answer(
        &mut self,
        unasked: ReadError,
        call: impl FnOnce(&mut Open) -> Result<(), IngestError>,
    ) -> Result<(), IngestError> {
        let result = match &mut self.state {
            State::Open(open) => call(open),
            State::Ended { end, .. } => end.and(Err(IngestError::Read(unasked))),
        };

        if let Err(error) = result {
            self.end(Err(error));
        }

        result
    }

    fn end(&mut self, end: Result<u32, IngestError>) {
        let counts = self.counts();

        self.state = State::Ended { end, counts };
    }
}

impl Open {
    fn counts(&self) -> Counts {
        Counts {
            peak_base_bytes: self.cache.peak,
            ..self.counts
        }
    }

    fn bytes(&self) -> Option<usize> {
        let part = match &self.part {
            Part::Payload { inflating, .. } => inflating.bytes(),
            Part::Header { .. } | Part::Head { .. } | Part::Trailer | Part::End => 0,
        };

        bytes_of::<Entry>(self.entries.capacity())?
            .checked_add(bytes_of::<Named>(self.ids.capacity())?)?
            .checked_add(bytes_of::<u32>(self.deferred.capacity())?)?
            .checked_add(self.cache.bytes())?
            .checked_add(part)?
            .checked_add(self.work.as_ref().map_or(Some(0), Rebuild::bytes)?)?
            .checked_add(match &self.asked {
                Some(Asked::ReadBack { work, .. } | Asked::RebuildBase { work, .. }) => {
                    work.bytes()?
                }
                Some(Asked::FinishBase(_)) | None => 0,
            })?
            .checked_add(self.finish.as_ref().map_or(Some(0), Finish::bytes)?)?
            .checked_add(self.held.as_ref().map_or(Some(0), Ingested::bytes)?)
    }

    pub(super) fn charge(&mut self, bytes: usize, at: At) -> Result<(), ReadError> {
        let max = self.limits.max_total_bytes;

        self.counts.charged = u64::try_from(bytes)
            .ok()
            .and_then(|bytes| self.counts.charged.checked_add(bytes))
            .filter(|&charged| charged <= max)
            .ok_or(ReadError::TotalTooLarge { at, max })?;

        Ok(())
    }

    pub(super) fn entry(&self, index: u32) -> Result<Entry, ReadError> {
        usize::try_from(index)
            .ok()
            .and_then(|index| self.entries.get(index))
            .copied()
            .ok_or(ReadError::Invariant("an entry past the entries"))
    }

    pub(super) fn entry_mut(&mut self, index: u32) -> Result<&mut Entry, ReadError> {
        usize::try_from(index)
            .ok()
            .and_then(|index| self.entries.get_mut(index))
            .ok_or(ReadError::Invariant("an entry past the entries"))
    }

    pub(super) fn within_object_limit(&self, at: usize, size: u64) -> Result<usize, ReadError> {
        usize::try_from(size)
            .ok()
            .filter(|&size| size <= self.limits.max_object_bytes)
            .ok_or(ReadError::ObjectTooLarge {
                offset: at,
                size,
                max: self.limits.max_object_bytes,
            })
    }

    fn nothing_asked(&self) -> Result<(), ReadError> {
        match self.asked {
            None => Ok(()),
            Some(_) => Err(ReadError::OutOfTurn),
        }
    }

    fn feed(&mut self, bytes: &[u8], out: &mut Out) -> Result<(usize, Next), IngestError> {
        self.nothing_asked()?;

        if self.finish.is_some() {
            return Err(ReadError::OutOfTurn.into());
        }

        self.within_pack_limit(bytes.len())?;
        self.hand_on_held(out)?;

        if let Some(next) = self.run_work(out)? {
            return Ok((0, next));
        }

        let total = self
            .tail_len
            .checked_add(bytes.len())
            .ok_or(ReadError::Invariant("fed past the address space"))?;
        let Some(mut ahead) = total.checked_sub(TRAILER) else {
            self.hold_back(bytes)?;

            return Ok((bytes.len(), Next::More));
        };

        while ahead > 0 && self.tail_len > 0 {
            if out.full {
                return Ok((0, Next::More));
            }

            let tail = self.tail;
            let part = tail
                .get(..ahead.min(self.tail_len))
                .ok_or(ReadError::Invariant("a tail past its room"))?;
            let (taken, next) = self.take(part, out)?;
            let left = self
                .tail_len
                .checked_sub(taken)
                .ok_or(ReadError::Invariant("took more than the tail"))?;

            self.tail.copy_within(taken..self.tail_len, 0);
            self.tail_len = left;
            ahead = ahead
                .checked_sub(taken)
                .ok_or(ReadError::Invariant("took past the tail"))?;

            if let Some(next) = next {
                return Ok((0, next));
            }
        }

        let mut used = 0usize;

        while used < ahead {
            if out.full {
                return Ok((used, Next::More));
            }

            let rest = bytes
                .get(used..ahead)
                .ok_or(ReadError::Invariant("fed past the bytes"))?;
            let (taken, next) = self.take(rest, out)?;

            used = used
                .checked_add(taken)
                .ok_or(ReadError::Invariant("fed past the address space"))?;

            if let Some(next) = next {
                return Ok((used, next));
            }
        }

        self.hold_back(bytes.get(used..).unwrap_or_default())?;

        Ok((bytes.len(), Next::More))
    }

    fn hold_back(&mut self, bytes: &[u8]) -> Result<(), ReadError> {
        let end = self
            .tail_len
            .checked_add(bytes.len())
            .filter(|&end| end <= TRAILER)
            .ok_or(ReadError::Invariant("held back more than a checksum"))?;

        self.tail
            .get_mut(self.tail_len..end)
            .ok_or(ReadError::Invariant("held back more than a checksum"))?
            .copy_from_slice(bytes);
        self.tail_len = end;

        Ok(())
    }

    fn within_pack_limit(&self, more: usize) -> Result<(), ReadError> {
        let max = self.limits.max_pack_bytes;
        let len = self
            .fed
            .checked_add(self.tail_len)
            .and_then(|len| len.checked_add(more))
            .ok_or(ReadError::Invariant("fed past the address space"))?;

        if len > max {
            return Err(ReadError::PackTooLarge {
                len: len as u64,
                max,
            });
        }

        Ok(())
    }

    fn took(&mut self, bytes: &[u8], hashed: bool) -> Result<usize, ReadError> {
        if hashed {
            self.sha.update(bytes);
        }

        self.fed = self
            .fed
            .checked_add(bytes.len())
            .ok_or(ReadError::Invariant("fed past the address space"))?;

        Ok(bytes.len())
    }

    fn take(&mut self, rest: &[u8], out: &mut Out) -> Result<(usize, Option<Next>), IngestError> {
        match &mut self.part {
            Part::Header { got, len } => {
                let (got, len) = (*got, *len);

                self.take_header(rest, got, len).map(|taken| (taken, None))
            }
            Part::Head { at, got, len } => {
                let (at, got, len) = (*at, *got, *len);

                self.take_head(rest, at, got, len)
                    .map(|taken| (taken, None))
            }
            Part::Payload { .. } => self.take_payload(rest, out),
            Part::Trailer | Part::End => Err(ReadError::Junk { offset: self.fed }.into()),
        }
    }

    fn take_header(
        &mut self,
        rest: &[u8],
        mut got: [u8; HEADER],
        len: usize,
    ) -> Result<usize, IngestError> {
        let (n, full) = fill(&mut got, len, rest)?;
        let taken = self.took(rest.get(..n).unwrap_or_default(), true)?;

        if !full {
            self.part = Part::Header {
                got,
                len: len
                    .checked_add(n)
                    .ok_or(ReadError::Invariant("a long header"))?,
            };

            return Ok(taken);
        }

        let [b'P', b'A', b'C', b'K', v0, v1, v2, v3, c0, c1, c2, c3] = got else {
            return Err(ReadError::NotAPack.into());
        };
        let version = u32::from_be_bytes([v0, v1, v2, v3]);

        if version != 2 && version != 3 {
            return Err(ReadError::UnsupportedVersion(version).into());
        }

        let count = u32::from_be_bytes([c0, c1, c2, c3]);

        if count > self.limits.max_objects {
            return Err(ReadError::TooManyObjects {
                count,
                max: self.limits.max_objects,
            }
            .into());
        }

        let most = usize::try_from(count)
            .unwrap_or(usize::MAX)
            .min(self.limits.max_pack_bytes / MIN_ENTRY);

        self.entries
            .try_reserve_exact(most)
            .map_err(|_| out_of_memory::<Entry>(most, None))?;
        self.ids
            .try_reserve_exact(most)
            .map_err(|_| out_of_memory::<Named>(most, None))?;
        self.count = count;
        self.part = self.after_entries(0);

        Ok(taken)
    }

    fn after_entries(&self, entries: usize) -> Part {
        if u32::try_from(entries).is_ok_and(|n| n == self.count) {
            Part::Trailer
        } else {
            Part::Head {
                at: self.fed,
                got: [0; LONGEST],
                len: 0,
            }
        }
    }

    fn take_head(
        &mut self,
        rest: &[u8],
        at: usize,
        mut got: [u8; LONGEST],
        len: usize,
    ) -> Result<usize, IngestError> {
        let (n, _) = fill(&mut got, len, rest)?;
        let have = len
            .checked_add(n)
            .ok_or(ReadError::Invariant("a long head"))?;
        let Some(head) = head::parse(got.get(..have).unwrap_or_default(), at)? else {
            if have == LONGEST {
                return Err(ReadError::Invariant("an entry header past the longest").into());
            }

            self.part = Part::Head { at, got, len: have };

            return self
                .took(rest.get(..n).unwrap_or_default(), true)
                .map_err(Into::into);
        };
        let n = head
            .len
            .checked_sub(len)
            .ok_or(ReadError::Invariant("an entry header shorter than read"))?;

        self.took(rest.get(..n).unwrap_or_default(), true)?;
        self.begin_entry(at, head)?;

        Ok(n)
    }

    fn begin_entry(&mut self, at: usize, head: head::Head) -> Result<(), ReadError> {
        let size = self.within_object_limit(at, head.size)?;

        self.charge(size, At::Entry(at))?;

        let stored = match head.form {
            Form::Whole(kind) => Stored::Whole(kind),
            Form::Ofs(offset) => Stored::Delta {
                base: Base::Entry(self.entry_at(offset, at)?),
                resolved: None,
            },
            Form::Ref(id) => Stored::Delta {
                base: Base::Id(id),
                resolved: None,
            },
        };
        let sink = match stored {
            Stored::Whole(kind) => Sink::Whole(
                object_digest(kind, size),
                (kind != ObjectType::Blob || self.cache.keeps(size)).then(Vec::new),
            ),
            Stored::Delta { .. } => Sink::Keep(Vec::new()),
        };
        let index = u32::try_from(self.entries.len())
            .map_err(|_| ReadError::Invariant("more entries than the count"))?;

        if self.entries.len() == self.entries.capacity() {
            self.entries.try_reserve(1).map_err(|_| {
                no_room_for_one_more::<Entry>(self.entries.len(), Some(At::Entry(at)))
            })?;
        }

        self.entries.push(Entry {
            at,
            start: self.fed,
            end: self.fed,
            size,
            crc: 0,
            stored,
        });
        self.part = Part::Payload {
            entry: index,
            inflating: Inflating::new(&mut self.z, sink, size),
            crc: Crc::new(),
        };

        Ok(())
    }

    fn entry_at(&self, offset: usize, delta: usize) -> Result<u32, ReadError> {
        let index = self
            .entries
            .binary_search_by_key(&offset, |e| e.at)
            .map_err(|_| ReadError::Unresolved {
                offset: delta,
                deltas: 1,
            })?;

        u32::try_from(index).map_err(|_| ReadError::Invariant("more entries than the count"))
    }

    fn take_payload(
        &mut self,
        rest: &[u8],
        out: &mut Out,
    ) -> Result<(usize, Option<Next>), IngestError> {
        let Part::Payload {
            entry,
            inflating,
            crc,
        } = &mut self.part
        else {
            return Err(ReadError::Invariant("a payload read outside one").into());
        };
        let index = *entry;
        let start = usize::try_from(index)
            .ok()
            .and_then(|index| self.entries.get(index))
            .ok_or(ReadError::Invariant("a payload of no entry"))?
            .at;
        let taken = inflating
            .take(&mut self.z, rest)
            .map_err(|error| zlib_error(start, error))?;
        let used = match taken {
            Taken::More => rest.len(),
            Taken::Ended { used } => used,
        };
        let bytes = rest.get(..used).unwrap_or_default();

        crc.update(bytes);

        let Taken::Ended { .. } = taken else {
            return Ok((self.took(bytes, true)?, None));
        };
        let crc = crc.sum();
        let part = std::mem::replace(&mut self.part, Part::End);
        let Part::Payload { inflating, .. } = part else {
            return Err(ReadError::Invariant("a payload read outside one").into());
        };

        self.took(bytes, true)?;

        let end = self.fed;
        let e = self.entry_mut(index)?;

        e.end = end;
        e.crc = crc;
        self.part = self.after_entries(self.entries.len());

        let next = self.landed(index, inflating.sink, out)?;

        Ok((used, next))
    }

    fn landed(
        &mut self,
        index: u32,
        sink: Sink,
        out: &mut Out,
    ) -> Result<Option<Next>, IngestError> {
        let e = self.entry(index)?;

        match (e.stored, sink) {
            (Stored::Whole(kind), Sink::Whole(sha, data)) => {
                let id = ObjectId(sha.finalize().into());
                self.resolved(index, kind, id, data, out)?;

                Ok(None)
            }
            (Stored::Whole(_), Sink::Keep(_)) => {
                Err(ReadError::Invariant("a whole object inflated without a digest").into())
            }
            (
                Stored::Delta {
                    base: Base::Entry(base),
                    ..
                },
                Sink::Keep(delta),
            ) if self.entry(base)?.kind().is_some() => {
                let result = self.within_result_limit(e.at, &delta)?;

                match self.cache.get(Key::Entry(base))? {
                    Some(held) => {
                        let kind = held.kind;
                        let data = delta::apply(&held.data, &delta, result)
                            .map_err(|error| delta_error(e.at, error))?;

                        self.resolved(index, kind, hash(kind, &data), Some(data), out)?;

                        Ok(None)
                    }
                    None => {
                        self.work = Some(Rebuild::new(self, index)?);

                        self.run_work(out)
                    }
                }
            }
            (Stored::Delta { .. }, Sink::Keep(delta)) => {
                self.result_size(e.at, &delta)?;
                self.defer(index)?;

                Ok(None)
            }
            (Stored::Delta { .. }, Sink::Whole(..)) => {
                Err(ReadError::Invariant("a delta hashed as it inflated").into())
            }
        }
    }

    pub(super) fn within_result_limit(
        &mut self,
        at: usize,
        delta: &[u8],
    ) -> Result<usize, ReadError> {
        let size = self.result_size(at, delta)?;

        self.charge(size, At::Entry(at))?;

        Ok(size)
    }

    fn result_size(&self, at: usize, delta: &[u8]) -> Result<usize, ReadError> {
        let head = delta
            .get(..delta.len().min(delta::SIZES_BYTES))
            .unwrap_or_default();
        let size = delta::result_size(head).map_err(|error| delta_error(at, error))?;

        self.within_object_limit(at, size)
    }

    fn defer(&mut self, index: u32) -> Result<(), ReadError> {
        let at = self.entry(index)?.at;

        self.deferred
            .try_reserve(1)
            .map_err(|_| no_room_for_one_more::<u32>(self.deferred.len(), Some(At::Entry(at))))?;
        self.deferred.push(index);

        Ok(())
    }

    pub(super) fn resolved(
        &mut self,
        index: u32,
        kind: ObjectType,
        id: ObjectId,
        data: Option<Vec<u8>>,
        out: &mut Out,
    ) -> Result<(), IngestError> {
        let e = self.entry(index)?;
        let size = data.as_ref().map_or(e.size, Vec::len);
        let base = match e.stored {
            Stored::Whole(_) => None,
            Stored::Delta {
                base: Base::Entry(base),
                ..
            } => Some(DeltaBase::At(self.entry(base)?.at)),
            Stored::Delta {
                base: Base::Id(base),
                ..
            } if base == id => return Err(IngestError::Duplicate(id)),
            Stored::Delta {
                base: Base::Id(base),
                ..
            } => Some(DeltaBase::Id(base)),
        };

        match &mut self.entry_mut(index)?.stored {
            Stored::Whole(_) => {}
            Stored::Delta { resolved, .. } => *resolved = Some(kind),
        }

        self.ids
            .try_reserve(1)
            .map_err(|_| IngestError::OutOfMemory {
                size: one_more::<Named>(self.ids.len()),
                id,
            })?;
        self.ids.push(Named { id, entry: index });

        let content = match data {
            Some(data) if self.cache.keeps(data.len()) => {
                let content = match kind {
                    ObjectType::Blob => Content::Blob,
                    ObjectType::Commit | ObjectType::Tree | ObjectType::Tag => {
                        Content::of(kind, copy(&data, id)?)
                    }
                };

                self.cache.put(Key::Entry(index), Held { kind, data })?;
                content
            }
            Some(data) => Content::of(kind, data),
            None => Content::Blob,
        };

        self.hand_on(
            Ingested {
                id,
                size,
                entry: e.at..e.end,
                base,
                content,
            },
            out,
        )?;
        self.woke(index, id)
    }

    fn hand_on_held(&mut self, out: &mut Out) -> Result<(), IngestError> {
        match self.held.take() {
            Some(held) => self.hand_on(held, out),
            None => Ok(()),
        }
    }

    fn hand_on(&mut self, object: Ingested, out: &mut Out) -> Result<(), IngestError> {
        let bytes = object
            .bytes()
            .ok_or(ReadError::Invariant("an object past the address space"))?;
        let total = out
            .bytes
            .checked_add(bytes)
            .filter(|&total| total <= out.budget);

        match total {
            None if !out.objects.is_empty() => {
                self.held = Some(object);
                out.full = true;

                return Ok(());
            }
            Some(_) | None => {}
        }

        out.objects
            .try_reserve(1)
            .map_err(|_| IngestError::OutOfMemory {
                size: one_more::<Ingested>(out.objects.len()),
                id: object.id,
            })?;
        out.objects.push(object);
        out.bytes = total.unwrap_or(out.budget);
        out.full = out.bytes >= out.budget;

        Ok(())
    }

    fn finish(&mut self, out: &mut Out) -> Result<Next, IngestError> {
        self.nothing_asked()?;
        self.hand_on_held(out)?;

        if let Some(next) = self.run_work(out)? {
            return Ok(next);
        }

        if out.full {
            return Ok(Next::More);
        }

        if self.finish.is_none() {
            if self.fed == 0 && self.tail_len == 0 {
                return Ok(Next::Done(0));
            }

            self.ended()?;
            self.part = Part::End;
            self.finish = Some(Finish::new(self)?);
        }

        self.run_finish(out)
    }

    fn ended(&mut self) -> Result<(), IngestError> {
        let fed = self
            .fed
            .checked_add(self.tail_len)
            .ok_or(ReadError::Invariant("fed past the address space"))?;

        if fed < HEADER + TRAILER {
            return Err(ReadError::NotAPack.into());
        }

        match &self.part {
            Part::Trailer if self.tail_len == TRAILER => {
                if std::mem::take(&mut self.sha).finalize().as_slice() != self.tail {
                    return Err(ReadError::BadChecksum.into());
                }

                Ok(())
            }
            Part::Head { at, .. } => Err(ReadError::Truncated { offset: *at }.into()),
            Part::Payload { entry, .. } => {
                Err(zlib_error(self.entry(*entry)?.at, ZlibError::Truncated).into())
            }
            Part::Header { .. } | Part::Trailer | Part::End => {
                Err(ReadError::Truncated { offset: self.fed }.into())
            }
        }
    }

    pub(super) fn run_work(&mut self, out: &mut Out) -> Result<Option<Next>, IngestError> {
        let Some(mut work) = self.work.take() else {
            return Ok(None);
        };

        match work.step(self)? {
            Some(Needs::Read { at, len }) => {
                self.asked = Some(Asked::ReadBack { work, len });

                Ok(Some(Next::Read { at, len }))
            }
            Some(Needs::Base(id)) => {
                self.asked = Some(Asked::RebuildBase { work, id });

                Ok(Some(Next::NeedBase(id)))
            }
            None => {
                let (target, held) = work.built()?;
                let Held { kind, data } = held;
                let id = hash(kind, &data);

                self.resolved(target, kind, id, Some(data), out)?;

                Ok(None)
            }
        }
    }

    fn read(&mut self, bytes: &[u8]) -> Result<(), IngestError> {
        let Some(Asked::ReadBack { mut work, len }) = self.asked.take() else {
            return Err(ReadError::UnaskedRead.into());
        };

        if bytes.len() != len {
            return Err(ReadError::UnaskedRead.into());
        }

        let result = work.read(self, bytes);

        self.work = Some(work);
        result.map_err(Into::into)
    }

    fn give_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), IngestError> {
        match self.asked.take() {
            Some(Asked::RebuildBase { mut work, id }) => {
                work.given(self.held_base(id, kind, data)?)?;
                self.work = Some(work);

                Ok(())
            }
            Some(Asked::FinishBase(id)) => {
                let held = self.held_base(id, kind, data)?;

                self.given_to_finish(id, held)
            }
            Some(Asked::ReadBack { .. }) | None => Err(ReadError::UnaskedBase.into()),
        }
    }

    fn held_base(
        &mut self,
        id: ObjectId,
        kind: ObjectType,
        data: &[u8],
    ) -> Result<Held, IngestError> {
        self.charge(data.len(), At::Base(id))?;

        let given = hash(kind, data);

        if given != id {
            return Err(ReadError::WrongBase { asked: id, given }.into());
        }

        Ok(Held {
            kind,
            data: copy(data, id)?,
        })
    }

    fn no_base(&mut self) -> Result<(), IngestError> {
        match self.asked.take() {
            Some(Asked::RebuildBase { id, .. }) => Err(ReadError::MissingBase(id).into()),
            Some(Asked::FinishBase(id)) => self.lacked_by_finish(id).map_err(Into::into),
            Some(Asked::ReadBack { .. }) | None => Err(ReadError::UnaskedBase.into()),
        }
    }
}

fn fill<const N: usize>(
    got: &mut [u8; N],
    len: usize,
    rest: &[u8],
) -> Result<(usize, bool), ReadError> {
    let room = got
        .get_mut(len..)
        .ok_or(ReadError::Invariant("filled past the room"))?;
    let n = room.len().min(rest.len());

    room.get_mut(..n)
        .zip(rest.get(..n))
        .map(|(to, from)| to.copy_from_slice(from))
        .ok_or(ReadError::Invariant("filled past the room"))?;

    Ok((n, n == room.len()))
}

pub(super) fn copy(data: &[u8], id: ObjectId) -> Result<Vec<u8>, IngestError> {
    let mut out = Vec::new();

    out.try_reserve_exact(data.len())
        .map_err(|_| IngestError::OutOfMemory {
            size: data.len(),
            id,
        })?;
    out.extend_from_slice(data);

    Ok(out)
}

fn one_more<T>(len: usize) -> usize {
    len.saturating_add(1).saturating_mul(size_of::<T>())
}

pub(super) fn bytes_of<T>(len: usize) -> Option<usize> {
    len.checked_mul(size_of::<T>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[expect(
        clippy::disallowed_macros,
        reason = "check the partial digest in a test"
    )]
    fn the_digest_of_each_retained_whole_object_includes_the_first_piece_before_the_next_arrives() {
        for (header, expected) in [
            (0x14, "bbb0b9b3ba608838c2d8f8a5cd5c0076249f5b5e"),
            (0x24, "c76fb7b4bd1c68256e0e2efbe10b31e6a4882dbb"),
            (0x34, "1a6a5d21e300ee64a4a980d2f2240e8ac8af409f"),
            (0x44, "0f576a8e8edcd99eef26eb5e26c503b7b88c2fb2"),
        ] {
            let mut stream = Stream::new(Limits {
                max_pack_bytes: 64,
                max_object_bytes: 4,
                max_objects: 1,
                max_total_bytes: 4,
                max_base_bytes: 1024,
            });
            stream.feed(b"PACK\0\0\0\x02\0\0\0\x01", 1024).unwrap();
            stream
                .feed(&[header, 0x78, 1, 1, 4, 0, 0xfb, 0xff, b'a', b'b'], 1024)
                .unwrap();
            stream.feed(&[0; TRAILER], 1024).unwrap();
            let State::Open(open) = stream.state else {
                panic!("expected an open stream")
            };
            let Part::Payload { inflating, .. } = open.part else {
                panic!("expected an incomplete payload")
            };
            let Sink::Whole(sha, data) = inflating.sink else {
                panic!("expected a whole object")
            };

            assert_eq!(
                (
                    ObjectId(sha.finalize().into()).to_hex().as_str(),
                    data.as_deref()
                ),
                (expected, Some(b"ab".as_slice()))
            );
        }
    }
}
