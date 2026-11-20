//! What a read refuses, and why: [`ReadError`], and [`Refused`], which says beside it what the
//! first pass had charged when it refused.

use super::{At, DISTANCE_BYTES, SIZE_BYTES};
use crate::delta::DeltaError;
use crate::object::ObjectId;
use crate::zlib::ZlibError;
use std::fmt;

/// Why a pack was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadError {
    /// The pack is `len` bytes, over [`Limits::max_pack_bytes`](crate::pack::Limits::max_pack_bytes). A `u64`, so that a pack longer
    /// than a `usize` holds (4 GiB or more on wasm32, in a binding's caller's memory) is refused
    /// for its length as any other pack over its limit is.
    PackTooLarge { len: u64, max: usize },
    /// It does not start with "PACK", or is too short to hold a header and a checksum.
    NotAPack,
    /// A version other than 2 or 3.
    UnsupportedVersion(u32),
    /// It holds more entries than [`Limits::max_objects`](crate::pack::Limits::max_objects).
    TooManyObjects { count: u32, max: u32 },
    /// The trailing SHA-1 is not the SHA-1 of what comes before it.
    BadChecksum,
    /// The entry at `offset` is cut short.
    Truncated { offset: usize },
    /// The entry at `offset` has a type and size of more than 9 bytes, or a distance of more
    /// than 8.
    NumberTooLong { offset: usize },
    /// An entry type that is not 1-4, 6 or 7.
    BadType { number: u8, offset: usize },
    /// An ofs-delta whose base would start before the first entry.
    BaseBeforePack { offset: usize },
    /// An ofs-delta whose distance is 0: its base would be itself.
    DeltaOnItself { offset: usize },
    /// The entry at `offset`, or what it makes as a delta, is over
    /// [`Limits::max_object_bytes`](crate::pack::Limits::max_object_bytes).
    ObjectTooLarge {
        offset: usize,
        size: u64,
        max: usize,
    },
    /// The entries, what the deltas make and the bases given come to more than
    /// [`Limits::max_total_bytes`](crate::pack::Limits::max_total_bytes), `at` the entry or the base given that goes over.
    TotalTooLarge { at: At, max: u64 },
    /// The zlib stream of the entry at `offset` cannot be read, or makes another size than its
    /// header says.
    Zlib { offset: usize, error: ZlibError },
    /// The delta at `offset` cannot be applied to its base.
    Delta { offset: usize, error: DeltaError },
    /// Bytes between the last entry and the checksum, from `offset`.
    Junk { offset: usize },
    /// The bases deltas still need are over [`Limits::max_base_bytes`](crate::pack::Limits::max_base_bytes), `at` the entry whose
    /// object, or the base given, would be held.
    BasesTooLarge { at: At, max: usize },
    /// No memory could be had for `size` bytes: the host's limit, not the pusher's fault, so
    /// never reported as a malformed pack. `at` is the entry or the base the memory was for;
    /// `None` for what is the whole pack's: its copy, the index of its entries, its deltas
    /// filed by base.
    OutOfMemory { size: usize, at: Option<At> },
    /// The reader's own invariant broke: `what` says which. No input reaches it; it is an
    /// error rather than a panic, or a fallback that would read as valid input, all the same.
    Invariant(&'static str),
    /// The caller has no object with this id, which a delta needs as its base.
    MissingBase(ObjectId),
    /// `deltas` deltas whose bases never appeared, the first of them at `offset`: an ofs-delta
    /// pointing at no entry, or deltas in a cycle.
    Unresolved { offset: usize, deltas: usize },
    /// [`Reader::give_base`](crate::pack::Reader::give_base) or [`Reader::no_base`](crate::pack::Reader::no_base) was called when no base was asked for.
    UnaskedBase,
    /// [`Reader::give_base`](crate::pack::Reader::give_base) was given another object than the one asked for.
    WrongBase { asked: ObjectId, given: ObjectId },
}

impl ReadError {
    /// Whether the pack was refused for being over a limit rather than for being malformed.
    pub fn is_limit(&self) -> bool {
        match self {
            Self::PackTooLarge { .. }
            | Self::TooManyObjects { .. }
            | Self::ObjectTooLarge { .. }
            | Self::TotalTooLarge { .. }
            | Self::BasesTooLarge { .. } => true,
            Self::NotAPack
            | Self::UnsupportedVersion(_)
            | Self::BadChecksum
            | Self::Truncated { .. }
            | Self::NumberTooLong { .. }
            | Self::BadType { .. }
            | Self::BaseBeforePack { .. }
            | Self::DeltaOnItself { .. }
            | Self::Zlib { .. }
            | Self::Delta { .. }
            | Self::Junk { .. }
            | Self::OutOfMemory { .. }
            | Self::Invariant(_)
            | Self::MissingBase(_)
            | Self::Unresolved { .. }
            | Self::UnaskedBase
            | Self::WrongBase { .. } => false,
        }
    }

    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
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
            Self::BasesTooLarge { .. } => "pack.bases_too_large",
            Self::OutOfMemory { .. } => "pack.out_of_memory",
            Self::Invariant(_) => "pack.invariant",
            Self::MissingBase(_) => "pack.missing_base",
            Self::Unresolved { .. } => "pack.unresolved",
            Self::UnaskedBase => "pack.unasked_base",
            Self::WrongBase { .. } => "pack.wrong_base",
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
            // As f64 only to print: a size off by a byte in the 16th digit is still the size.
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
            Self::BasesTooLarge { at, max } => write!(
                f,
                "the pack's delta bases need over {} MiB held at once, at {at}",
                *max as f64 / MIB
            ),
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
        }
    }
}

// The message of a wrapper says what it wraps too: a binding hands on the code, the cause's code
// and the message, not the chain.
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
            | Self::BasesTooLarge { .. }
            | Self::OutOfMemory { .. }
            | Self::Invariant(_)
            | Self::MissingBase(_)
            | Self::Unresolved { .. }
            | Self::UnaskedBase
            | Self::WrongBase { .. } => None,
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
            | Self::BasesTooLarge { .. }
            | Self::OutOfMemory { .. }
            | Self::Invariant(_)
            | Self::MissingBase(_)
            | Self::Unresolved { .. }
            | Self::UnaskedBase
            | Self::WrongBase { .. } => None,
        }
    }

    fn is_limit(&self) -> bool {
        ReadError::is_limit(self)
    }

    fn blame(&self) -> crate::Blame {
        match self {
            // The cause's own fault, but for a limit: a stream or a delta over its size is
            // malformed, not over a limit the caller set, as `is_limit` says.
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
            | Self::TotalTooLarge { .. }
            | Self::BasesTooLarge { .. } => crate::Blame::Limit,
            Self::OutOfMemory { .. }
            | Self::Invariant(_)
            | Self::UnaskedBase
            | Self::WrongBase { .. } => crate::Blame::Host,
        }
    }
}

/// A wrapped error's fault as the wrapper's: the host's stays the host's, and anything else is
/// the input's.
fn input_unless_host(blame: crate::Blame) -> crate::Blame {
    match blame {
        crate::Blame::Host => crate::Blame::Host,
        crate::Blame::Input | crate::Blame::Limit => crate::Blame::Input,
    }
}

/// A pack [`Reader::new_charged`] refused: why, and what the first pass had charged to
/// [`Limits::max_total_bytes`] by then, as [`Reader::charged`] would have (each entry's size, and
/// a delta's result, charged before it was inflated). A caller with a wider budget debits it, so
/// a refused pack costs it the work done, as a read pack does.
pub(crate) struct Refused {
    pub(crate) error: ReadError,
    pub(crate) charged: u64,
}

/// The error for the zlib stream of the entry at `offset`. Memory the host could not give is
/// its own error: the pack is not to blame for it.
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

/// The error for the delta at `offset`, with memory the host could not give its own error, as
/// in [`zlib_error`].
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
