use self::bases::{Base, Bases};
pub use self::errors::ReadError;
pub(crate) use self::errors::Refused;
use super::{OFS_DELTA, REF_DELTA, number_type};
use crate::object::{ObjectId, ObjectType, hash};
use flate2::Decompress;
use std::fmt;
use std::ops::Range;

mod bases;
mod errors;
mod index;
mod resolve;

pub const BASE_BYTES: usize = 256 << 20;

const SIZE_BYTES: u32 = 9;

const DISTANCE_BYTES: u32 = 8;

const HEADER: usize = 12;

const TRAILER: usize = 20;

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
pub enum At {
    Entry(usize),
    Base(ObjectId),
}

impl fmt::Display for At {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Entry(offset) => write!(f, "the entry at {offset}"),
            Self::Base(id) => write!(f, "the base {id}"),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    Object(Object),
    NeedBase(ObjectId),
    Done(u32),
}

pub(super) enum ReadStep {
    Full(Step),
    Resolved {
        object: Object,
        entry: Range<usize>,
        base: Option<DeltaBase>,
    },
    WholeBlob {
        id: ObjectId,
        size: usize,
        entry: Range<usize>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeltaBase {
    At(usize),
    Id(ObjectId),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Object {
    pub id: ObjectId,
    pub kind: ObjectType,
    pub data: Vec<u8>,
    pub encoding: Option<Encoding>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Encoding {
    Whole(Range<usize>),
    Delta(Delta),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delta {
    pub base: ObjectId,
    pub size: usize,
    pub z: Range<usize>,
}

#[derive(Debug, Clone, Copy)]
enum Kind {
    Whole(ObjectType, Option<ObjectId>),
    OfsDelta(usize),
    RefDelta(ObjectId),
}

#[derive(Debug, Clone, Copy)]
struct Indexed {
    offset: usize,
    kind: Kind,
    size: usize,
    start: usize,
    end: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Key {
    Offset(usize),
    Id(ObjectId),
}

impl Indexed {
    fn base(&self) -> Option<Key> {
        match self.kind {
            Kind::Whole(..) => None,
            Kind::OfsDelta(offset) => Some(Key::Offset(offset)),
            Kind::RefDelta(id) => Some(Key::Id(id)),
        }
    }
}

pub struct Reader {
    pack: Checked,
    max_object_bytes: usize,
    count: u32,
    entries: Vec<Indexed>,
    next_entry: u32,
    next_outside: u32,
    ready: Vec<u32>,
    bases: Bases,
    budget: Budget,
    asked: Option<ObjectId>,
    lacked: Vec<ObjectId>,
    failed: Option<ReadError>,
}

impl Reader {
    pub fn new(pack: &[u8], limits: Limits) -> Result<Self, ReadError> {
        Self::new_charged(pack, limits, false).map_err(|refused| refused.error)
    }

    pub(super) fn new_charged(
        pack: &[u8],
        limits: Limits,
        hash_blobs: bool,
    ) -> Result<Self, Refused> {
        within_pack_limit(pack.len() as u64, &limits)?;

        Self::first_pass(pack, limits, hash_blobs)
    }

    pub fn next(&mut self, pack: &[u8]) -> Result<Step, ReadError> {
        self.sticky(|reader| match reader.step(pack, &mut None)? {
            ReadStep::Full(step) => Ok(step),
            ReadStep::Resolved { object, .. } => Ok(Step::Object(object)),
            ReadStep::WholeBlob { .. } => {
                Err(ReadError::Invariant("a reader step omitted a blob body"))
            }
        })
    }

    pub(super) fn check_pack(&mut self, pack: &[u8]) -> Result<(), ReadError> {
        self.sticky(|reader| reader.pack.same(pack).map(|_| ()))
    }

    pub(super) fn next_ingest(
        &mut self,
        pack: &[u8],
        decoder: &mut Option<Decompress>,
    ) -> Result<ReadStep, ReadError> {
        self.sticky(|reader| reader.step(pack, decoder))
    }

    fn sticky<T>(
        &mut self,
        call: impl FnOnce(&mut Self) -> Result<T, ReadError>,
    ) -> Result<T, ReadError> {
        if let Some(error) = self.failed {
            return Err(error);
        }

        let result = call(self);

        if let Err(error) = result {
            self.failed = Some(error);
        }

        result
    }

    pub(crate) fn bytes(&self) -> Option<usize> {
        self.entries
            .capacity()
            .checked_mul(std::mem::size_of::<Indexed>())?
            .checked_add(
                self.ready
                    .capacity()
                    .checked_mul(std::mem::size_of::<u32>())?,
            )?
            .checked_add(
                self.lacked
                    .capacity()
                    .checked_mul(std::mem::size_of::<ObjectId>())?,
            )?
            .checked_add(self.bases.bytes()?)
    }

    pub fn charged(&self) -> u64 {
        self.budget.charged
    }

    pub fn peak_base_bytes(&self) -> usize {
        self.bases.peak
    }

    pub(super) fn count(&self) -> u32 {
        self.count
    }

    pub fn give_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), ReadError> {
        self.sticky(|reader| reader.take_base(kind, data))
    }

    fn take_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), ReadError> {
        let (id, _) = self.admit_base(data.len() as u64)?;

        same_base(kind, id, data)?;

        let base = Base {
            kind,
            id,
            data: copy(data, Some(At::Base(id)))?,
            entry: None,
        };

        self.keep_base(base)
    }

    fn admit_base(&mut self, len: u64) -> Result<(ObjectId, usize), ReadError> {
        let id = self.asked.take().ok_or(ReadError::UnaskedBase)?;
        let at = At::Base(id);

        self.budget.charge(len, at)?;

        let len = usize::try_from(len).map_err(|_| ReadError::BasesTooLarge {
            at,
            max: self.bases.max,
        })?;

        self.bases.room_for(len, at)?;

        Ok((id, len))
    }

    fn keep_base(&mut self, base: Base) -> Result<(), ReadError> {
        let key = Key::Id(base.id);
        let at = At::Base(base.id);

        self.bases.hold(key, base, at)?;
        self.ready_the_deltas_already_looked_at(key, at)
    }

    pub fn no_base(&mut self) -> Result<(), ReadError> {
        self.sticky(|reader| {
            let id = reader.asked.take().ok_or(ReadError::UnaskedBase)?;

            reader
                .lacked
                .try_reserve(1)
                .map_err(|_| ReadError::OutOfMemory {
                    size: reader
                        .lacked
                        .len()
                        .checked_add(1)
                        .map_or(usize::MAX, bytes_of::<ObjectId>),
                    at: Some(At::Base(id)),
                })?;
            reader.lacked.push(id);

            Ok(())
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Checked {
    len: usize,
    checksum: Option<[u8; TRAILER]>,
}

impl Checked {
    fn of(pack: &[u8]) -> Self {
        Self {
            len: pack.len(),
            checksum: pack.last_chunk::<TRAILER>().copied(),
        }
    }

    fn same<'a>(&self, pack: &'a [u8]) -> Result<&'a [u8], ReadError> {
        if Self::of(pack) == *self {
            Ok(pack)
        } else {
            Err(ReadError::OtherPack)
        }
    }
}

pub(super) fn bytes_of<T>(len: usize) -> usize {
    len.saturating_mul(size_of::<T>())
}

fn within_pack_limit(len: u64, limits: &Limits) -> Result<usize, Refused> {
    usize::try_from(len)
        .ok()
        .filter(|&n| n <= limits.max_pack_bytes)
        .ok_or(Refused {
            error: ReadError::PackTooLarge {
                len,
                max: limits.max_pack_bytes,
            },
            charged: 0,
        })
}

fn same_base(kind: ObjectType, id: ObjectId, data: &[u8]) -> Result<(), ReadError> {
    let given = hash(kind, data);

    if given == id {
        Ok(())
    } else {
        Err(ReadError::WrongBase { asked: id, given })
    }
}

fn copy(data: &[u8], at: Option<At>) -> Result<Vec<u8>, ReadError> {
    let mut out = Vec::new();

    out.try_reserve_exact(data.len())
        .map_err(|_| ReadError::OutOfMemory {
            size: data.len(),
            at,
        })?;
    out.extend_from_slice(data);

    Ok(out)
}

struct Budget {
    charged: u64,
    max: u64,
}

impl Budget {
    fn charge(&mut self, bytes: u64, at: At) -> Result<(), ReadError> {
        self.charged = self
            .charged
            .checked_add(bytes)
            .filter(|&charged| charged <= self.max)
            .ok_or(ReadError::TotalTooLarge { at, max: self.max })?;

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_possible_truncation,
        clippy::disallowed_macros,
        clippy::disallowed_methods
    )]

    use super::errors::{ReadError, delta_error, zlib_error};
    use super::*;
    use crate::delta::DeltaError;
    use crate::zlib::ZlibError;

    #[test]
    fn reports_memory_zlib_or_a_delta_could_not_have_as_out_of_memory_not_a_bad_pack() {
        let out_of_memory = ReadError::OutOfMemory {
            size: 5,
            at: Some(At::Entry(12)),
        };

        assert_eq!(
            zlib_error(12, ZlibError::OutOfMemory { size: 5 }),
            out_of_memory
        );
        assert_eq!(
            delta_error(12, DeltaError::OutOfMemory { size: 5 }),
            out_of_memory
        );
        assert_eq!(
            zlib_error(12, ZlibError::Corrupt),
            ReadError::Zlib {
                offset: 12,
                error: ZlibError::Corrupt
            }
        );
        assert_eq!(
            delta_error(12, DeltaError::ReservedOp),
            ReadError::Delta {
                offset: 12,
                error: DeltaError::ReservedOp
            }
        );
    }
}
