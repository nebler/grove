use super::head::{DISTANCE_BYTES, SIZE_BYTES};
use crate::delta::DeltaError;
use crate::object::ObjectId;
use std::fmt;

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
use crate::zlib::ZlibError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadError {
    PackTooLarge {
        len: u64,
        max: usize,
    },
    NotAPack,
    UnsupportedVersion(u32),
    TooManyObjects {
        count: u32,
        max: u32,
    },
    BadChecksum,
    Truncated {
        offset: usize,
    },
    NumberTooLong {
        offset: usize,
    },
    BadType {
        number: u8,
        offset: usize,
    },
    BaseBeforePack {
        offset: usize,
    },
    DeltaOnItself {
        offset: usize,
    },
    ObjectTooLarge {
        offset: usize,
        size: u64,
        max: usize,
    },
    TotalTooLarge {
        at: At,
        max: u64,
    },
    Zlib {
        offset: usize,
        error: ZlibError,
    },
    Delta {
        offset: usize,
        error: DeltaError,
    },
    Junk {
        offset: usize,
    },
    OutOfMemory {
        size: usize,
        at: Option<At>,
    },
    Invariant(&'static str),
    MissingBase(ObjectId),
    Unresolved {
        offset: usize,
        deltas: usize,
    },
    UnaskedBase,
    WrongBase {
        asked: ObjectId,
        given: ObjectId,
    },
    UnaskedRead,
    OutOfTurn,
    ReadBackChanged {
        offset: usize,
    },
}

impl ReadError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::PackTooLarge { .. } => "pack.too_large",
            Self::NotAPack => "pack.not_a_pack",
            Self::UnsupportedVersion(_) => "pack.unsupported_version",
            Self::TooManyObjects { .. } => "pack.too_many_objects",
            Self::BadChecksum => "pack.bad_checksum",
            Self::Truncated { .. } => "pack.truncated",
            Self::NumberTooLong { .. } => "pack.number_too_long",
            Self::BadType { .. } => "pack.bad_type",
            Self::BaseBeforePack { .. } => "pack.base_before_pack",
            Self::DeltaOnItself { .. } => "pack.delta_on_itself",
            Self::ObjectTooLarge { .. } => "pack.object_too_large",
            Self::TotalTooLarge { .. } => "pack.total_too_large",
            Self::Zlib { .. } => "pack.zlib",
            Self::Delta { .. } => "pack.delta",
            Self::Junk { .. } => "pack.junk",
            Self::OutOfMemory { .. } => "pack.out_of_memory",
            Self::Invariant(_) => "pack.invariant",
            Self::MissingBase(_) => "pack.missing_base",
            Self::Unresolved { .. } => "pack.unresolved",
            Self::UnaskedBase => "pack.unasked_base",
            Self::WrongBase { .. } => "pack.wrong_base",
            Self::UnaskedRead => "pack.unasked_read",
            Self::OutOfTurn => "pack.out_of_turn",
            Self::ReadBackChanged { .. } => "pack.read_back_changed",
        }
    }
}

impl fmt::Display for ReadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        const MIB: f64 = 1048576.0;

        match self {
            Self::PackTooLarge { len, max } => write!(
                f,
                "a pack of {:.1} MiB, over the limit of {} MiB",
                *len as f64 / MIB,
                *max as f64 / MIB
            ),
            Self::NotAPack => write!(f, "not a packfile"),
            Self::UnsupportedVersion(v) => write!(f, "pack version {v} is not supported"),
            Self::TooManyObjects { count, max } => {
                write!(f, "{count} objects, over the limit of {max} in one push")
            }
            Self::BadChecksum => write!(f, "pack checksum mismatch"),
            Self::Truncated { offset } => write!(f, "pack entry at {offset} is cut short"),
            Self::NumberTooLong { offset } => {
                write!(
                    f,
                    "pack entry at {offset}: a size over {SIZE_BYTES} bytes or a distance over {DISTANCE_BYTES}"
                )
            }
            Self::BadType { number, offset } => {
                write!(f, "bad pack entry type {number} at {offset}")
            }
            Self::BaseBeforePack { offset } => {
                write!(f, "ofs-delta at {offset} points before the pack")
            }
            Self::DeltaOnItself { offset } => {
                write!(f, "ofs-delta at {offset} is its own base")
            }
            Self::ObjectTooLarge { offset, size, max } => write!(
                f,
                "pack entry at {offset}: an object of {:.1} MiB, over the limit of {} MiB per file",
                *size as f64 / MIB,
                *max as f64 / MIB
            ),
            Self::TotalTooLarge { at, max } => write!(
                f,
                "the pack costs over {} MiB to read, at {at}",
                *max as f64 / MIB
            ),
            Self::Zlib { offset, error } => write!(f, "pack entry at {offset}: {error}"),
            Self::Delta { offset, error } => write!(f, "delta at {offset}: {error}"),
            Self::Junk { offset } => write!(f, "pack has junk at the end, from {offset}"),
            Self::OutOfMemory { size, at: Some(at) } => {
                write!(f, "no memory for {size} bytes, at {at}")
            }
            Self::OutOfMemory { size, at: None } => write!(f, "no memory for {size} bytes"),
            Self::Invariant(what) => write!(f, "the pack reader is broken: {what}"),
            Self::MissingBase(id) => write!(f, "unresolvable delta: no base {id}"),
            Self::Unresolved { offset, deltas } => write!(
                f,
                "unresolvable deltas: bases of {deltas} never resolved, the first at {offset}"
            ),
            Self::UnaskedBase => write!(f, "a base was given when none was asked for"),
            Self::WrongBase { asked, given } => {
                write!(f, "base {asked} was asked for and {given} given")
            }
            Self::UnaskedRead => write!(f, "bytes were given that were not asked for"),
            Self::OutOfTurn => write!(f, "a call that does not answer what the reader asked"),
            Self::ReadBackChanged { offset } => write!(
                f,
                "the stored bytes of the entry at {offset} are not the bytes it was read from"
            ),
        }
    }
}

impl std::error::Error for ReadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Zlib { error, .. } => Some(error),
            Self::Delta { error, .. } => Some(error),
            Self::PackTooLarge { .. }
            | Self::NotAPack
            | Self::UnsupportedVersion(_)
            | Self::TooManyObjects { .. }
            | Self::BadChecksum
            | Self::Truncated { .. }
            | Self::NumberTooLong { .. }
            | Self::BadType { .. }
            | Self::BaseBeforePack { .. }
            | Self::DeltaOnItself { .. }
            | Self::ObjectTooLarge { .. }
            | Self::TotalTooLarge { .. }
            | Self::Junk { .. }
            | Self::OutOfMemory { .. }
            | Self::Invariant(_)
            | Self::MissingBase(_)
            | Self::Unresolved { .. }
            | Self::UnaskedBase
            | Self::WrongBase { .. }
            | Self::UnaskedRead
            | Self::OutOfTurn
            | Self::ReadBackChanged { .. } => None,
        }
    }
}

impl crate::CodedError for ReadError {
    fn code(&self) -> &'static str {
        ReadError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        match self {
            Self::Zlib { error, .. } => Some(error.code()),
            Self::Delta { error, .. } => Some(error.code()),
            Self::PackTooLarge { .. }
            | Self::NotAPack
            | Self::UnsupportedVersion(_)
            | Self::TooManyObjects { .. }
            | Self::BadChecksum
            | Self::Truncated { .. }
            | Self::NumberTooLong { .. }
            | Self::BadType { .. }
            | Self::BaseBeforePack { .. }
            | Self::DeltaOnItself { .. }
            | Self::ObjectTooLarge { .. }
            | Self::TotalTooLarge { .. }
            | Self::Junk { .. }
            | Self::OutOfMemory { .. }
            | Self::Invariant(_)
            | Self::MissingBase(_)
            | Self::Unresolved { .. }
            | Self::UnaskedBase
            | Self::WrongBase { .. }
            | Self::UnaskedRead
            | Self::OutOfTurn
            | Self::ReadBackChanged { .. } => None,
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Zlib { error, .. } => input_unless_host(crate::CodedError::blame(error)),
            Self::Delta { error, .. } => input_unless_host(crate::CodedError::blame(error)),
            Self::NotAPack
            | Self::UnsupportedVersion(_)
            | Self::BadChecksum
            | Self::Truncated { .. }
            | Self::NumberTooLong { .. }
            | Self::BadType { .. }
            | Self::BaseBeforePack { .. }
            | Self::DeltaOnItself { .. }
            | Self::Junk { .. }
            | Self::MissingBase(_)
            | Self::Unresolved { .. } => crate::Blame::Input,
            Self::PackTooLarge { .. }
            | Self::TooManyObjects { .. }
            | Self::ObjectTooLarge { .. }
            | Self::TotalTooLarge { .. } => crate::Blame::Limit,
            Self::OutOfMemory { .. }
            | Self::Invariant(_)
            | Self::UnaskedBase
            | Self::WrongBase { .. }
            | Self::UnaskedRead
            | Self::OutOfTurn
            | Self::ReadBackChanged { .. } => crate::Blame::Host,
        }
    }
}

fn input_unless_host(blame: crate::Blame) -> crate::Blame {
    match blame {
        crate::Blame::Host => crate::Blame::Host,
        crate::Blame::Input | crate::Blame::Limit => crate::Blame::Input,
    }
}

pub(super) fn zlib_error(offset: usize, error: ZlibError) -> ReadError {
    match error {
        ZlibError::OutOfMemory { size } => ReadError::OutOfMemory {
            size,
            at: Some(At::Entry(offset)),
        },
        ZlibError::Corrupt
        | ZlibError::Truncated
        | ZlibError::TooLarge { .. }
        | ZlibError::WrongSize { .. }
        | ZlibError::Deflate
        | ZlibError::Invariant => ReadError::Zlib { offset, error },
    }
}

pub(super) fn delta_error(offset: usize, error: DeltaError) -> ReadError {
    match error {
        DeltaError::OutOfMemory { size } => ReadError::OutOfMemory {
            size,
            at: Some(At::Entry(offset)),
        },
        DeltaError::TooShort { .. }
        | DeltaError::Truncated
        | DeltaError::SizeTooLong
        | DeltaError::PaddedSize
        | DeltaError::WrongBase { .. }
        | DeltaError::TooLarge { .. }
        | DeltaError::CopyOutOfRange
        | DeltaError::ReservedOp
        | DeltaError::WrongSize => ReadError::Delta { offset, error },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestError {
    Read(ReadError),
    Duplicate(ObjectId),
    OutOfMemory { size: usize, id: ObjectId },
}

impl IngestError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Read(error) => error.code(),
            Self::Duplicate(_) => "ingest.duplicate",
            Self::OutOfMemory { .. } => "ingest.out_of_memory",
        }
    }
}

impl From<ReadError> for IngestError {
    fn from(error: ReadError) -> Self {
        Self::Read(error)
    }
}

impl fmt::Display for IngestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Read(error) => error.fmt(f),
            Self::Duplicate(id) => write!(f, "the object {id} appears twice in the pack"),
            Self::OutOfMemory { size, id } => {
                write!(f, "no memory for {size} bytes, for the object {id}")
            }
        }
    }
}

impl std::error::Error for IngestError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Read(error) => error.source(),
            Self::Duplicate(_) | Self::OutOfMemory { .. } => None,
        }
    }
}

impl crate::CodedError for IngestError {
    fn code(&self) -> &'static str {
        IngestError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        match self {
            Self::Read(error) => crate::CodedError::cause_code(error),
            Self::Duplicate(_) | Self::OutOfMemory { .. } => None,
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Read(error) => crate::CodedError::blame(error),
            Self::Duplicate(_) => crate::Blame::Input,
            Self::OutOfMemory { .. } => crate::Blame::Host,
        }
    }
}

pub(super) fn out_of_memory<T>(len: usize, at: Option<At>) -> ReadError {
    ReadError::OutOfMemory {
        size: len.saturating_mul(size_of::<T>()),
        at,
    }
}

pub(super) fn no_room_for_one_more<T>(len: usize, at: Option<At>) -> ReadError {
    ReadError::OutOfMemory {
        size: len.saturating_add(1).saturating_mul(size_of::<T>()),
        at,
    }
}
