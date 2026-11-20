//! Reading a pushed pack, in two passes as git's index-pack does.
//!
//! The first pass, in [`Reader::new`], checks the pack's length against its limit before
//! anything else, then the header and the checksum, and finds where each entry is and what it
//! makes, inflating each within the size its header claims, once that size is charged to
//! [`Limits::max_total_bytes`]. Nothing is kept of what it inflates: it learns each stream's
//! length and checks the sizes against the limits, so a pack over them is refused before any
//! object is handed on. A whole entry's object goes through a small buffer and is never held
//! ([`zlib::measure`]); a delta is held while its sizes are read, within its own size.
//!
//! The second pass, driven by [`Reader::next`], resolves every object, deltas against their
//! bases, as soon as its base is resolved. A delta whose base comes later waits, filed under that
//! base, and is resolved right after it, with everything waiting on it in turn. So each entry is
//! resolved once, whatever the pack's order, and each lookup of a base, or of the deltas filed
//! under it, is logarithmic in the number of entries. A base is held in memory
//! only until its last delta is done, and what is held at once is bounded by
//! [`Limits::max_base_bytes`].
//!
//! The reader does no I/O and calls nothing back. The caller drives it one step at a time, and a
//! step is an object to store, a question (the base of a thin pack's delta, which only the
//! caller can find), or the end.
//!
//! The reader keeps a copy of the pack, which it makes itself, and the steps hold nothing
//! borrowed: where an object's compressed bytes are is a range of [`Reader::pack`], not a slice
//! of it. A binding (a Node addon, a WebAssembly class) keeps the reader between calls, and a
//! value kept between calls can neither borrow from a buffer JavaScript handed in nor from bytes
//! it owns itself. So the binding hands JavaScript the range, and copies that range out of
//! [`Reader::pack`] when JavaScript asks for the bytes; a Rust caller indexes it. The reader
//! copies the pack, and each base it is given, inside: memory the host cannot give for them is
//! [`ReadError::OutOfMemory`], as for every other allocation here, not an abort in a binding.

use super::{OFS_DELTA, REF_DELTA, number_type};
use crate::delta::{self, DeltaError};
use crate::object::{ObjectId, ObjectType, hash};
use crate::zlib::{self, ZlibError};
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;
use std::fmt;
use std::ops::Range;

/// The most bytes of delta bases held at once that grove allows: its [`Limits::max_base_bytes`].
pub const BASE_BYTES: usize = 256 << 20;

/// The most bytes an entry's type and size may take, as git reads them back: 4 bits, then 7 in
/// each of 8 more bytes, 60 bits in all, so a size cannot overflow a `u64`. git 2.50's
/// `index-pack` takes a header of any length, but its object reader (`unpack_object_header_buffer`)
/// stops at 9 bytes: `git cat-file` cannot read an object whose header is 10 bytes or more
/// ("bad object header"), even one padded with bytes that add no bits. So this refuses those,
/// as an object git could not serve. (The TypeScript reader stops at 8.)
const SIZE_BYTES: u32 = 9;

/// The most bytes an ofs-delta's distance may take. Each byte after the first adds 1 before
/// its 7 bits, so 8 bytes make at least 2^49, more than any pack's offsets, and neither the sum
/// nor the shift can overflow a `u64`. git 2.50 reads up to 10 bytes, then refuses one more
/// ("offset value overflow"), and refuses any distance past the pack's start ("delta base
/// offset is out of bound"): so it takes no distance this refuses.
const DISTANCE_BYTES: u32 = 8;

/// The bytes of the header before the first entry: "PACK", the version and the count.
const HEADER: usize = 12;

/// The bytes of the trailing SHA-1.
const TRAILER: usize = 20;

/// The fewest bytes an entry takes: a 1-byte header and the shortest zlib stream, a 2-byte
/// header, 2 bytes of an empty block and a 4-byte checksum. It only sizes the room the index
/// reserves first: an entry shorter than this would make the index grow, not fail.
const MIN_ENTRY: usize = 9;

/// What a pack may be and make.
///
/// Each bounds something the pack sizes, and none bounds another: what a pack makes does not
/// bound how long it is (a stream can carry any number of empty deflate blocks, which make
/// nothing), nor its length what it makes (32 MiB of zeros compresses to 32 KiB).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// The most bytes the pack itself may be, checked first, before anything of it is hashed,
    /// inflated or copied: the work of the first pass, and the reader's copy of the pack, grow
    /// with its length.
    pub max_pack_bytes: usize,
    /// The most one object, or one delta, may be: the per-file limit.
    pub max_object_bytes: usize,
    /// The most entries a pack may hold.
    ///
    /// It also bounds the reader's bookkeeping, beside its copy of the pack and the bases it
    /// holds (whose bytes [`Limits::max_base_bytes`] bounds), all of it reserved fallibly but
    /// the map of bases held. On a 64-bit host, when [`Reader::new`] returns an entry has
    /// cost at most 88 bytes of it: 56 for its place in the index and, for a delta, 32 to file
    /// it under its base. The steps after add, for a delta, 4 bytes while it is ready to
    /// resolve and 20 to note a base the caller lacked. Each is in a vector that keeps its room
    /// once it has grown: room for four from its first entry (16 and 80 bytes), and after that
    /// for at most twice what it has held, so 8 and 40 bytes a delta. And the map of bases
    /// held, a node or two for each base held at once.
    pub max_objects: u32,
    /// The most bytes a read may cost in all: each entry's stream as the first pass inflates
    /// it, for a delta also the object it makes, which the second pass builds, and every base
    /// the caller gives. It bounds a push's CPU and memory however small the pack.
    pub max_total_bytes: u64,
    /// The most bytes of delta bases held at once. A pack can make many large ones from few
    /// bytes (32 MiB of zeros compresses to 32 KiB), so what waits for its deltas has its own
    /// bound; a small host lowers it.
    pub max_base_bytes: usize,
}

/// Why a pack was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadError {
    /// The pack is `len` bytes, over [`Limits::max_pack_bytes`]. A `u64`, so that a pack longer
    /// than a `usize` holds (4 GiB or more on wasm32, in a binding's caller's memory) is refused
    /// for its length as any other pack over its limit is.
    PackTooLarge { len: u64, max: usize },
    /// It does not start with "PACK", or is too short to hold a header and a checksum.
    NotAPack,
    /// A version other than 2 or 3.
    UnsupportedVersion(u32),
    /// It holds more entries than [`Limits::max_objects`].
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
    /// [`Limits::max_object_bytes`].
    ObjectTooLarge {
        offset: usize,
        size: u64,
        max: usize,
    },
    /// The entries, what the deltas make and the bases given come to more than
    /// [`Limits::max_total_bytes`], `at` the entry or the base given that goes over.
    TotalTooLarge { at: At, max: u64 },
    /// The zlib stream of the entry at `offset` cannot be read, or makes another size than its
    /// header says.
    Zlib { offset: usize, error: ZlibError },
    /// The delta at `offset` cannot be applied to its base.
    Delta { offset: usize, error: DeltaError },
    /// Bytes between the last entry and the checksum, from `offset`.
    Junk { offset: usize },
    /// The bases deltas still need are over [`Limits::max_base_bytes`], `at` the entry whose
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
    /// [`Reader::give_base`] or [`Reader::no_base`] was called when no base was asked for.
    UnaskedBase,
    /// [`Reader::give_base`] was given another object than the one asked for.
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

/// Where in a read a limit was reached or memory ran out: an entry of the pack, or a base the
/// caller was asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum At {
    /// The entry at this offset of the pack.
    Entry(usize),
    /// The base with this id, given with [`Reader::give_base`] or answered with
    /// [`Reader::no_base`].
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

/// One step of reading a pack.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    /// The next object, resolved.
    Object(Object),
    /// A delta's base is not in the pack: the caller answers with [`Reader::give_base`] or
    /// [`Reader::no_base`] before the next step. Asked once for each id. As git does, it may
    /// ask for a base the pack itself makes later, when the first delta on it comes before the
    /// delta that makes it: that costs the caller one lookup, and no answer is wrong.
    NeedBase(ObjectId),
    /// Every entry is resolved. The number is the pack's count of entries.
    Done(u32),
}

/// An object of the pack. Its content is the caller's: the reader hands it over and keeps no
/// copy of it, but for a base that deltas still need. It cannot be cloned: a copy of its bytes
/// is the caller's to make, where the caller can say what happens when there is no room.
#[derive(Debug, PartialEq, Eq)]
pub struct Object {
    pub id: ObjectId,
    pub kind: ObjectType,
    pub data: Vec<u8>,
    /// How it arrived, for a store to keep as it is. `None` for a delta that makes its own base:
    /// its result was never compressed, and a delta of an object on itself is nothing to reuse.
    pub encoding: Option<Encoding>,
}

/// How an object arrived in the pack. The compressed bytes are a range of [`Reader::pack`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Encoding {
    /// A whole object: where its zlib stream is in the pack, which a store can keep without
    /// compressing it again.
    Whole(Range<usize>),
    /// A delta on another object.
    Delta(Delta),
}

/// A delta an object arrived as: its base, the delta's own size and where its zlib stream is in
/// [`Reader::pack`]. Kept so packs sent later can reuse it, as git does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delta {
    pub base: ObjectId,
    pub size: usize,
    pub z: Range<usize>,
}

/// A pack [`Reader::new_charged`] refused: why, and what the first pass had charged to
/// [`Limits::max_total_bytes`] by then, as [`Reader::charged`] would have (each entry's size, and
/// a delta's result, charged before it was inflated). A caller with a wider budget debits it, so
/// a refused pack costs it the work done, as a read pack does.
pub(crate) struct Refused {
    pub(crate) error: ReadError,
    pub(crate) charged: u64,
}

/// What an entry is: a whole object, or a delta and where its base is.
#[derive(Debug, Clone, Copy)]
enum Kind {
    Whole(ObjectType),
    /// The offset in the pack of the base's entry.
    OfsDelta(usize),
    RefDelta(ObjectId),
}

/// One entry, as the first pass found it.
#[derive(Debug, Clone, Copy)]
struct Indexed {
    offset: usize,
    kind: Kind,
    /// What the entry's zlib stream makes: the object, or for a delta the delta itself.
    size: usize,
    /// Where the zlib stream starts and ends.
    start: usize,
    end: usize,
}

/// What a base is known by: an ofs-delta names its base's offset, a ref-delta its id.
///
/// The maps keyed by it are `BTreeMap`s, not `HashMap`s: a ref-delta's id is 20 bytes the pusher
/// picks, and on wasm32-unknown-unknown the standard library's hash seed is predictable, so a
/// pusher could precompute ids that collide. A B-tree costs O(log n) whatever the keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Key {
    Offset(usize),
    Id(ObjectId),
}

impl Indexed {
    /// What this entry's base is known by, for a delta.
    fn base(&self) -> Option<Key> {
        match self.kind {
            Kind::Whole(_) => None,
            Kind::OfsDelta(offset) => Some(Key::Offset(offset)),
            Kind::RefDelta(id) => Some(Key::Id(id)),
        }
    }
}

/// A base held for the deltas that still need it.
struct Base {
    kind: ObjectType,
    id: ObjectId,
    data: Vec<u8>,
}

/// A delta, filed under the key its base is known by.
#[derive(Debug, Clone, Copy)]
struct OnBase {
    key: Key,
    /// The delta's index in the reader's `entries`.
    entry: u32,
    /// On the first of a key's deltas, how many of them are not resolved yet; 0 on the others.
    /// The key's one count is kept where a search for the key lands.
    left: u32,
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
struct Bases {
    /// One for each delta of the pack: it grows with the pack, so it is reserved fallibly, once,
    /// in [`Reader::new`].
    deltas: Vec<OnBase>,
    /// The bases held. A `BTreeMap`, which the standard library cannot grow fallibly: this is
    /// the one piece of the reader's bookkeeping AGENTS.md's exception covers. It holds at most
    /// one base for each key the deltas name, so at most one for each delta, and the caller's
    /// [`Limits::max_objects`] bounds it.
    held: BTreeMap<Key, Base>,
    bytes: usize,
    max: usize,
}

impl Bases {
    /// The deltas among `entries`, filed by their bases, and no base held.
    fn new(entries: &[Indexed], max: usize) -> Result<Self, ReadError> {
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
    fn on(&self, key: Key) -> &[OnBase] {
        let (start, len) = self.find(key);

        self.deltas
            .get(start..)
            .and_then(|rest| rest.get(..len))
            .unwrap_or_default()
    }

    /// How many deltas on `key` are not resolved yet.
    fn left(&self, key: Key) -> u32 {
        self.on(key).first().map_or(0, |d| d.left)
    }

    /// Whether a delta needs `key` and it is not held yet. An entry the pack holds twice is held
    /// once, and released once.
    fn wants(&self, key: Key) -> bool {
        self.left(key) > 0 && !self.held.contains_key(&key)
    }

    /// The bytes held once `len` more are, or [`ReadError::BasesTooLarge`] `at` the entry or
    /// base they are for, if that is over the bound.
    fn room_for(&self, len: usize, at: At) -> Result<usize, ReadError> {
        self.bytes
            .checked_add(len)
            .filter(|&bytes| bytes <= self.max)
            .ok_or(ReadError::BasesTooLarge { at, max: self.max })
    }

    fn hold(&mut self, key: Key, base: Base, at: At) -> Result<(), ReadError> {
        self.bytes = self.room_for(base.data.len(), at)?;
        self.held.insert(key, base);

        Ok(())
    }

    /// One delta of `key` is done; the base goes once its last one is.
    fn release(&mut self, key: Key) -> Result<(), ReadError> {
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
    fn unresolved(&self) -> impl Iterator<Item = &OnBase> {
        self.deltas
            .chunk_by(|a, b| a.key == b.key)
            .filter_map(<[OnBase]>::first)
            .filter(|d| d.left > 0)
    }
}

/// Reads one pack, one [`Step`] at a time. It owns a copy of the pack, so that a binding can
/// keep it between calls (see the module's doc); [`Reader::pack`] lends it back.
///
/// After an error, every call to [`Reader::next`], [`Reader::give_base`] and
/// [`Reader::no_base`] returns that error again.
///
/// # Examples
///
/// The loop a caller writes: store each object, answer each base asked for from the store, and
/// stop at the end. Here the pack is thin: its one entry is "hello, world" as a delta on
/// "hello", which only the store has.
///
/// ```
/// use grove_format::object::{ObjectType, hash};
/// use grove_format::pack::{BASE_BYTES, Limits, Reader, Step};
/// use std::collections::BTreeMap;
///
/// # use grove_format::pack::{Entry, Writer};
/// # fn main() -> Result<(), Box<dyn std::error::Error>> {
/// # let hello = hash(ObjectType::Blob, b"hello");
/// # let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
/// # let z = grove_format::zlib::deflate(&delta)?;
/// # let (mut writer, header) = Writer::new(1, false);
/// # let entry = Entry::Delta { id: hash(ObjectType::Blob, b"hello, world"), base: hello, size: delta.len(), z: &z };
/// # let pack = [&header[..], &writer.entry(&entry)?.parts().concat(), &writer.finish()?].concat();
/// let limits = Limits {
///     max_pack_bytes: 1 << 30,
///     max_object_bytes: 32 << 20,
///     max_objects: 100_000,
///     max_total_bytes: 1 << 30,
///     max_base_bytes: BASE_BYTES,
/// };
/// // The caller's store: what earlier pushes left, and where this pack's objects go.
/// let mut store = BTreeMap::from([(hello, (ObjectType::Blob, b"hello".to_vec()))]);
/// // The reader takes the pack; the objects it hands on are the caller's.
/// let mut reader = Reader::new(&pack, limits)?;
///
/// loop {
///     match reader.next()? {
///         Step::Object(object) => {
///             store.insert(object.id, (object.kind, object.data));
///         }
///         // The store keeps its object; the reader copies what it is given, and holds the copy
///         // until the deltas on it are done.
///         Step::NeedBase(id) => match store.get(&id) {
///             Some((kind, data)) => reader.give_base(*kind, data)?,
///             None => reader.no_base()?,
///         },
///         Step::Done(_) => break,
///     }
/// }
///
/// let id = hash(ObjectType::Blob, b"hello, world");
///
/// assert_eq!(store.get(&id), Some(&(ObjectType::Blob, b"hello, world".to_vec())));
/// # Ok(())
/// # }
/// ```
pub struct Reader {
    pack: Vec<u8>,
    max_object_bytes: usize,
    count: u32,
    /// Every entry, as the first pass found it: it grows with the pack, so it is reserved
    /// fallibly.
    entries: Vec<Indexed>,
    /// The next entry the second pass looks at: every entry before it has been looked at.
    next_entry: u32,
    /// Once every entry has been looked at: the next one to look at for a base outside the pack.
    next_outside: u32,
    // The bookkeeping below grows with the pack too, at most one item for each entry. Every
    // vector of it is grown fallibly; the map of the bases held is the exception (see `Bases`).
    /// The entries, by their index in `entries`, whose base is held (or that have none), to
    /// resolve next.
    ready: Vec<u32>,
    /// Every delta, by its base, and the bases held.
    bases: Bases,
    budget: Budget,
    /// The base the caller has been asked for and has not answered.
    asked: Option<ObjectId>,
    /// The ids the caller said it does not have, in the order asked. A delta on one of them may
    /// still be resolved: a later entry of the pack can make it.
    lacked: Vec<ObjectId>,
    failed: Option<ReadError>,
}

impl Reader {
    /// Checks `pack`'s header, checksum and limits, and finds every entry (the first pass). An
    /// empty pack is a push with nothing to send: it reads as no objects. The reader keeps a copy
    /// of the pack for as long as it lives. The copy is made first, once the pack's length is
    /// within its limit, and the first pass reads the copy: what the reader keeps is what it
    /// checked, whatever becomes of the caller's bytes (a binding's buffer that its host may
    /// change) while it reads.
    ///
    /// # Errors
    ///
    /// A [`ReadError`] for a pack that is malformed or over `limits`, found before any object is
    /// handed on, and [`ReadError::OutOfMemory`] if the copy of the pack, or the reader's index
    /// of it, cannot be had. A pack over [`Limits::max_pack_bytes`] is refused before anything
    /// else is looked at, its copy included.
    pub fn new(pack: &[u8], limits: Limits) -> Result<Self, ReadError> {
        Self::new_charged(pack, limits).map_err(|refused| refused.error)
    }

    /// [`Reader::new`], which on a refusal also says what the first pass had charged to
    /// [`Limits::max_total_bytes`] by then ([`Refused`]).
    pub(crate) fn new_charged(pack: &[u8], limits: Limits) -> Result<Self, Refused> {
        // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
        within_pack_limit(pack.len() as u64, &limits)?;

        // Copied first, and only the copy read from here on: what is checked is what is kept.
        let pack = copy(pack, None).map_err(|error| Refused { error, charged: 0 })?;

        Self::first_pass(pack, limits)
    }

    /// [`Reader::new_charged`] for a pack of `len` bytes that is not in this program's memory to
    /// lend as a slice (a WebAssembly binding's, which lies in JavaScript's): its length is
    /// checked against [`Limits::max_pack_bytes`], and room for the copy found, before `fill` is
    /// called to write the pack into the copy, which is `len` bytes long, zeros until then. A pack
    /// refused there is never filled. `len` is a `u64`, so that a pack longer than a `usize` holds
    /// (4 GiB or more on wasm32) is refused against the limit, a `usize`, as the borrowed path
    /// refuses a pack over it, before any conversion.
    pub(crate) fn new_filled(
        len: u64,
        limits: Limits,
        fill: impl FnOnce(&mut [u8]),
    ) -> Result<Self, Refused> {
        let len = within_pack_limit(len, &limits)?;

        let mut pack = zeroed(len, None).map_err(|error| Refused { error, charged: 0 })?;

        fill(&mut pack);

        Self::first_pass(pack, limits)
    }

    /// The first pass over `pack`, the reader's own copy: its header, checksum and entries.
    fn first_pass(pack: Vec<u8>, limits: Limits) -> Result<Self, Refused> {
        let mut budget = Budget {
            charged: 0,
            max: limits.max_total_bytes,
        };
        // An empty pack is a push with nothing to send: no entries.
        let indexed = if pack.is_empty() {
            Ok((0, Vec::new()))
        } else {
            check_header(&pack, &limits).and_then(|count| {
                index(&pack, count, &limits, &mut budget).map(|entries| (count, entries))
            })
        };
        let refused = |error| Refused {
            error,
            charged: budget.charged,
        };
        let (count, entries) = indexed.map_err(refused)?;
        let bases = Bases::new(&entries, limits.max_base_bytes).map_err(refused)?;

        Ok(Self {
            pack,
            max_object_bytes: limits.max_object_bytes,
            count,
            entries,
            next_entry: 0,
            next_outside: 0,
            ready: Vec::new(),
            bases,
            budget,
            asked: None,
            lacked: Vec::new(),
            failed: None,
        })
    }

    /// The next step: an object, a base to ask the caller for, or the end.
    ///
    /// # Errors
    ///
    /// A [`ReadError`] for an entry that cannot be resolved, or bases over
    /// [`Limits::max_base_bytes`].
    #[expect(
        clippy::should_implement_trait,
        reason = "not an iterator: a step may be a question the caller answers before the next"
    )]
    pub fn next(&mut self) -> Result<Step, ReadError> {
        self.sticky(Self::step)
    }

    /// Runs `call` unless the read has failed, and keeps the error it fails with, so that each
    /// call after it returns that error again. The error is `Copy`: the reader keeps one and
    /// hands the caller another.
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

    /// The pack being read, which the ranges in an [`Encoding`] index.
    pub fn pack(&self) -> &[u8] {
        &self.pack
    }

    /// The bytes this read has cost so far, as [`Limits::max_total_bytes`] counts them. A caller
    /// with a wider budget (the store's request meter) debits it.
    pub fn charged(&self) -> u64 {
        self.budget.charged
    }

    /// Answers [`Step::NeedBase`]: the base is the object of type `kind` with content `data`,
    /// which the reader copies. The deltas waiting for it are resolved in the steps that follow.
    /// Its length counts against [`Limits::max_total_bytes`] and must fit beside the bases held
    /// ([`Limits::max_base_bytes`]), and then it is hashed: a base that is another object than
    /// the one asked for fails the read ([`ReadError::WrongBase`]), since it would otherwise be
    /// recorded as a stored delta's base and corrupt the packs sent later. The checks that need
    /// only its length come before the hash, so that [`Reader::give_base_filled`], which has no
    /// bytes until it has made room for them, answers as this does.
    ///
    /// # Errors
    ///
    /// The [`ReadError`] the read fails with, which [`Reader::next`] returns again: a base not
    /// asked for, over a limit, or not the one asked for (in that order), memory for its copy
    /// that cannot be had, or the error the read had already failed with.
    pub fn give_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), ReadError> {
        self.sticky(|reader| reader.take_base(kind, data))
    }

    /// [`Reader::give_base`] for a base of `len` bytes that is not in this program's memory to
    /// lend as a slice (a WebAssembly binding's, which lies in JavaScript's): the checks that need
    /// only the length are made first, so a base refused by them is never copied; then the copy
    /// is reserved, `len` bytes, and `fill` writes the base into it (zeros until then), and it is
    /// hashed and kept, at a capacity of its length. The checks, their order and the answers are
    /// [`Reader::give_base`]'s. `len` is a `u64`, so that a caller whose bytes may be longer than
    /// a `usize` holds (4 GiB or more on wasm32) is answered as the borrowed path would be: such
    /// a base cannot fit beside the bases held, whose limit is a `usize`.
    ///
    /// # Errors
    ///
    /// As [`Reader::give_base`].
    pub(crate) fn give_base_filled(
        &mut self,
        kind: ObjectType,
        len: u64,
        fill: impl FnOnce(&mut [u8]),
    ) -> Result<(), ReadError> {
        self.sticky(|reader| {
            let (id, len) = reader.admit_base(len)?;
            let mut data = zeroed(len, Some(At::Base(id)))?;

            fill(&mut data);
            same_base(kind, id, &data)?;
            reader.keep_base(Base { kind, id, data })
        })
    }

    fn take_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), ReadError> {
        // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
        let (id, _) = self.admit_base(data.len() as u64)?;

        same_base(kind, id, data)?;

        let base = Base {
            kind,
            id,
            data: copy(data, Some(At::Base(id)))?,
        };

        self.keep_base(base)
    }

    /// Checks what a base given of `len` bytes is by its length alone, before anything of it is
    /// read or kept: that one was asked for, that its length is within
    /// [`Limits::max_total_bytes`] (charged to it), and that the bases held have room for it.
    /// Returns the id asked for and the length as a `usize`.
    fn admit_base(&mut self, len: u64) -> Result<(ObjectId, usize), ReadError> {
        let id = self.asked.take().ok_or(ReadError::UnaskedBase)?;
        let at = At::Base(id);

        self.budget.charge(len, at)?;

        // A length a `usize` cannot hold is more than the room, whose limit is a `usize`.
        let len = usize::try_from(len).map_err(|_| ReadError::BasesTooLarge {
            at,
            max: self.bases.max,
        })?;

        // The room is checked before the copy is made, as for a base the pack makes.
        self.bases.room_for(len, at)?;

        Ok((id, len))
    }

    /// Holds `base`, checked by [`Reader::admit_base`] and [`same_base`], and wakes the deltas
    /// waiting for it.
    fn keep_base(&mut self, base: Base) -> Result<(), ReadError> {
        let key = Key::Id(base.id);
        let at = At::Base(base.id);

        self.bases.hold(key, base, at)?;
        self.wake(key, at)
    }

    /// Answers [`Step::NeedBase`]: there is no such object. The read goes on, because another
    /// entry of the pack may make it, as git's `index-pack --fix-thin` allows; if deltas still
    /// wait for it at the end, the read fails with [`ReadError::MissingBase`].
    ///
    /// # Errors
    ///
    /// The [`ReadError`] the read fails with, which [`Reader::next`] returns again: an answer
    /// when no base was asked for, memory to note the answer that cannot be had, or the error
    /// the read had already failed with.
    pub fn no_base(&mut self) -> Result<(), ReadError> {
        self.sticky(|reader| {
            let id = reader.asked.take().ok_or(ReadError::UnaskedBase)?;

            // One for each id asked for, at most one for each entry.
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

    fn step(&mut self) -> Result<Step, ReadError> {
        loop {
            // A question not answered yet is asked again.
            if let Some(id) = self.asked {
                return Ok(Step::NeedBase(id));
            }

            // Phase 1, first whenever it has anything: resolve an entry whose base is held.
            if let Some(index) = self.ready.pop() {
                return self.resolve(index).map(Step::Object);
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
                    Kind::Whole(_) | Kind::OfsDelta(_) => None,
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

            return Ok(Step::Done(self.count));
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
    fn wake(&mut self, key: Key, at: At) -> Result<(), ReadError> {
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
    fn resolve(&mut self, index: u32) -> Result<Object, ReadError> {
        let e = self
            .entry(index)
            .ok_or(ReadError::Invariant("an entry readied past the entries"))?;
        // The first pass found the stream within the pack, so the range is there.
        let z = self
            .pack
            .get(e.start..e.end)
            .ok_or(ReadError::Invariant("an entry's stream outside the pack"))?;
        // The first pass found the stream makes `e.size` bytes, within the per-file limit: its
        // output is allocated at once.
        let inflated = zlib::inflate_sized(z, e.size)
            .map_err(|error| zlib_error(e.offset, error))?
            .data;
        let object = match e.kind {
            Kind::Whole(kind) => Object {
                id: hash(kind, &inflated),
                kind,
                data: inflated,
                encoding: Some(Encoding::Whole(e.start..e.end)),
            },
            Kind::OfsDelta(offset) => self.apply(e, Key::Offset(offset), &inflated)?,
            Kind::RefDelta(id) => self.apply(e, Key::Id(id), &inflated)?,
        };

        let at = At::Entry(e.offset);

        for key in [Key::Offset(e.offset), Key::Id(object.id)] {
            if self.bases.wants(key) {
                // The room is checked before the copy is made, so memory never goes over the
                // bound, not even by the one object.
                self.bases.room_for(object.data.len(), at)?;

                let base = Base {
                    kind: object.kind,
                    id: object.id,
                    data: copy(&object.data, Some(at))?,
                };

                self.bases.hold(key, base, at)?;
                self.wake(key, at)?;
            }
        }

        if let Some(key) = e.base() {
            self.bases.release(key)?;
        }

        Ok(object)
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

/// The error for the zlib stream of the entry at `offset`. Memory the host could not give is
/// its own error: the pack is not to blame for it.
fn zlib_error(offset: usize, error: ZlibError) -> ReadError {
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
fn delta_error(offset: usize, error: DeltaError) -> ReadError {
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

/// The bytes `len` items of `T` take, as [`ReadError::OutOfMemory`] reports them; a size past
/// the address space is reported as the largest there is.
fn bytes_of<T>(len: usize) -> usize {
    len.saturating_mul(size_of::<T>())
}

/// [`ReadError::PackTooLarge`] for a pack of `len` bytes over [`Limits::max_pack_bytes`], before
/// anything of it is copied or looked at; otherwise `len` as a `usize`. A length a `usize` cannot
/// hold is over the limit, which is a `usize`.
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

/// [`ReadError::WrongBase`] unless `data`, of type `kind`, is the object `id` that was asked for.
fn same_base(kind: ObjectType, id: ObjectId, data: &[u8]) -> Result<(), ReadError> {
    let given = hash(kind, data);

    if given == id {
        Ok(())
    } else {
        Err(ReadError::WrongBase { asked: id, given })
    }
}

/// `len` zeros, for a copy that its caller writes (a pack, or a base given), in an allocation of
/// that size that may fail without aborting: then [`ReadError::OutOfMemory`] `at` what the copy
/// is of. Zeroed, though every byte is written over at once: a `Vec` whose bytes are left
/// uninitialised until they are written needs `unsafe` (`set_len`), which this crate forbids, and
/// js-sys's `copy_to_uninit`, which a WebAssembly binding would fill such room with, makes a
/// `&mut [u8]` of the uninitialised bytes inside it, which Rust's rules for references do not allow.
fn zeroed(len: usize, at: Option<At>) -> Result<Vec<u8>, ReadError> {
    let mut out = Vec::new();

    out.try_reserve_exact(len)
        .map_err(|_| ReadError::OutOfMemory { size: len, at })?;
    // Within the room just reserved: nothing more is allocated.
    out.resize(len, 0);

    Ok(out)
}

/// A copy of `data`, in an allocation of its size that may fail without aborting: then
/// [`ReadError::OutOfMemory`] `at` what the copy is of.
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

/// Checks the signature, version, count and checksum; returns the count.
fn check_header(pack: &[u8], limits: &Limits) -> Result<u32, ReadError> {
    let [b'P', b'A', b'C', b'K', v0, v1, v2, v3, c0, c1, c2, c3, ..] = *pack else {
        return Err(ReadError::NotAPack);
    };

    if pack.len() < HEADER + TRAILER {
        return Err(ReadError::NotAPack);
    }

    // As git's index-pack: 2 is what git writes, 3 differs only in ways no entry here uses.
    let version = u32::from_be_bytes([v0, v1, v2, v3]);

    if version != 2 && version != 3 {
        return Err(ReadError::UnsupportedVersion(version));
    }

    let count = u32::from_be_bytes([c0, c1, c2, c3]);

    if count > limits.max_objects {
        return Err(ReadError::TooManyObjects {
            count,
            max: limits.max_objects,
        });
    }

    let (body, trailer) = pack
        .split_last_chunk::<TRAILER>()
        .ok_or(ReadError::NotAPack)?;

    if Sha1::digest(body).as_slice() != trailer {
        return Err(ReadError::BadChecksum);
    }

    Ok(count)
}

/// The first pass: every entry's place, each inflated within the size its header claims, and
/// every size checked against the limits.
fn index(
    pack: &[u8],
    count: u32,
    limits: &Limits,
    budget: &mut Budget,
) -> Result<Vec<Indexed>, ReadError> {
    // Entries end before the trailer: nothing of an entry is read from the checksum.
    let (body, _) = pack
        .split_last_chunk::<TRAILER>()
        .ok_or(ReadError::Invariant("a pack shorter than its checksum"))?;
    let mut entries = Vec::new();
    // Room for the count the header claims, but no more than the pack's bytes can hold, so a
    // pack of a few bytes that claims `max_objects` reserves little. A count that is the truth
    // is reserved exactly, never doubled as a vector grows by itself.
    let room = usize::try_from(count)
        .unwrap_or(usize::MAX)
        .min(body.len() / MIN_ENTRY);
    let mut at = HEADER;

    entries
        .try_reserve_exact(room)
        .map_err(|_| ReadError::OutOfMemory {
            size: bytes_of::<Indexed>(room),
            at: None,
        })?;

    let check_size = |offset: usize, size: u64| {
        usize::try_from(size)
            .ok()
            .filter(|&size| size <= limits.max_object_bytes)
            .ok_or(ReadError::ObjectTooLarge {
                offset,
                size,
                max: limits.max_object_bytes,
            })
    };

    for _ in 0..count {
        let header = read_entry_header(body, at)?;
        let size = check_size(at, header.size)?;

        budget.charge(header.size, At::Entry(at))?;

        let stream = body.get(header.start..).ok_or(ReadError::Invariant(
            "an entry's stream starting past the pack",
        ))?;
        // A whole entry is measured, its object made through a small buffer and kept nowhere,
        // so a pack of large objects costs this pass no more memory than a pack of small ones.
        // A delta is inflated whole, within its own size, and the size it makes is read from the
        // two sizes that lead it, which take at most 20 bytes (`delta.rs` refuses more).
        let used = match header.kind {
            Kind::Whole(_) => zlib::measure(stream, size).map_err(|error| zlib_error(at, error))?,
            Kind::OfsDelta(_) | Kind::RefDelta(_) => {
                let made = zlib::inflate(stream, size).map_err(|error| zlib_error(at, error))?;
                let result =
                    delta::result_size(&made.data).map_err(|error| delta_error(at, error))?;

                check_size(at, result)?;
                budget.charge(result, At::Entry(at))?;

                made.used
            }
        };
        let end = header
            .start
            .checked_add(used)
            .ok_or(ReadError::Invariant("an entry ending past the pack"))?;

        // Past the room reserved, it grows as the entries are found.
        entries.try_reserve(1).map_err(|_| ReadError::OutOfMemory {
            size: entries
                .len()
                .checked_add(1)
                .map_or(usize::MAX, bytes_of::<Indexed>),
            at: Some(At::Entry(at)),
        })?;
        entries.push(Indexed {
            offset: at,
            kind: header.kind,
            size,
            start: header.start,
            end,
        });
        at = end;
    }

    // As git's index-pack: nothing between the last entry and the trailer.
    if at != body.len() {
        return Err(ReadError::Junk { offset: at });
    }

    Ok(entries)
}

/// The running count of what a read has cost, against [`Limits::max_total_bytes`]: what the
/// first pass inflates, what deltas make and the bases the caller gives.
struct Budget {
    charged: u64,
    max: u64,
}

impl Budget {
    /// Adds `bytes`, of the entry or base `at`, to the count, or fails if that goes over the
    /// most. The sum is checked, so sizes a pack claims cannot wrap it round.
    fn charge(&mut self, bytes: u64, at: At) -> Result<(), ReadError> {
        self.charged = self
            .charged
            .checked_add(bytes)
            .filter(|&charged| charged <= self.max)
            .ok_or(ReadError::TotalTooLarge { at, max: self.max })?;

        Ok(())
    }
}

/// An entry's header as read: what it is, the size its stream makes, and where that starts.
struct EntryHeader {
    kind: Kind,
    size: u64,
    start: usize,
}

/// Reads the header of the entry at `offset` of `body`.
fn read_entry_header(body: &[u8], offset: usize) -> Result<EntryHeader, ReadError> {
    let mut bytes = Bytes {
        rest: body
            .get(offset..)
            .ok_or(ReadError::Invariant("an entry starting past the pack"))?,
        offset,
    };
    let mut c = bytes.byte()?;
    let number = (c >> 4) & 7;
    let mut size = u64::from(c & 15);
    // 4 bits from the first byte, then 7 from each byte after it: where each byte's bits go,
    // for as many bytes as a size may take.
    let mut shifts = (4..4 + 7 * (SIZE_BYTES - 1)).step_by(7);

    while c & 0x80 != 0 {
        let shift = shifts.next().ok_or(ReadError::NumberTooLong { offset })?;

        c = bytes.byte()?;
        size |= u64::from(c & 0x7f) << shift;
    }

    let kind = match number {
        OFS_DELTA => {
            let mut c = bytes.byte()?;
            let mut distance = u64::from(c & 0x7f);
            // The bytes after the first a distance may take.
            let mut more = 1..DISTANCE_BYTES;

            // Each byte after the first adds 1 first, so that no two encodings mean one
            // distance. 8 bytes make under 2^57, so neither the sum nor the shift overflows.
            while c & 0x80 != 0 {
                more.next().ok_or(ReadError::NumberTooLong { offset })?;
                c = bytes.byte()?;

                let plus_one = distance
                    .checked_add(1)
                    .ok_or(ReadError::Invariant("a distance of 8 bytes past 64 bits"))?;

                distance = (plus_one << 7) | u64::from(c & 0x7f);
            }

            // The base must come before the delta. git refuses a distance of 0 here too, as
            // "delta base offset is out of bound"; let through, it would fail only at the end,
            // as a delta never resolved.
            if distance == 0 {
                return Err(ReadError::DeltaOnItself { offset });
            }

            // A distance past the address space (on wasm32) is before the pack too.
            let base = usize::try_from(distance)
                .ok()
                .and_then(|distance| offset.checked_sub(distance))
                .filter(|&base| base >= HEADER)
                .ok_or(ReadError::BaseBeforePack { offset })?;

            Kind::OfsDelta(base)
        }
        REF_DELTA => Kind::RefDelta(ObjectId(bytes.take_id()?)),
        _ => Kind::Whole(number_type(number).ok_or(ReadError::BadType { number, offset })?),
    };

    Ok(EntryHeader {
        kind,
        size,
        start: body
            .len()
            .checked_sub(bytes.rest.len())
            .ok_or(ReadError::Invariant("an entry header longer than the pack"))?,
    })
}

/// The bytes of an entry's header not read yet; `offset` is the entry's, for errors. `rest`
/// borrows from the pack's body (`'a`).
struct Bytes<'a> {
    rest: &'a [u8],
    offset: usize,
}

impl Bytes<'_> {
    fn byte(&mut self) -> Result<u8, ReadError> {
        let (&first, rest) = self.rest.split_first().ok_or(ReadError::Truncated {
            offset: self.offset,
        })?;

        self.rest = rest;

        Ok(first)
    }

    /// The next 20 bytes: a ref-delta's base.
    fn take_id(&mut self) -> Result<[u8; 20], ReadError> {
        let (&id, rest) = self.rest.split_first_chunk().ok_or(ReadError::Truncated {
            offset: self.offset,
        })?;

        self.rest = rest;

        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    // Tests may add, cast, assert, print and copy; clippy.toml allows them the rest.
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_possible_truncation,
        clippy::disallowed_macros,
        clippy::disallowed_methods
    )]

    use super::*;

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
