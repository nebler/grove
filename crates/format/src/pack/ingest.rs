//! Reading a push's pack for a store: what the store keeps of each object, in batches.
//!
//! [`Reader`] hands on each object inflated, with where its compressed bytes are in the pack.
//! A store keeps something else: each object compressed, the delta it arrived as (so packs sent
//! later can reuse it), and only for a commit, a tree or a tag the inflated bytes, which the
//! check of a ref move walks before anything is read back. [`Ingest`] turns the one into the
//! other, and hands the objects on in batches whose size the caller chooses, so that one batch
//! fills one of the store's transactions and a binding blocks its host for one batch at a time.
//!
//! For each object it gives what grove's TypeScript (`ingestPack` in
//! `packages/store/src/format/pack-read.ts`) gives its sink:
//!
//! - its id, type and size;
//! - its compressed bytes: for an entry that is a whole object, the entry's own zlib stream as it
//!   is in the pack, never compressed again; for a delta, the object it makes, deflated at
//!   level 2 ([`zlib::deflate`]);
//! - for a delta whose result is not its own base, the delta: its base's id (for an ofs-delta
//!   too, which names its base by where it is in the pack), the delta's own size and the
//!   entry's zlib stream as it is in the pack;
//! - the inflated bytes of a commit, a tree or a tag. A blob's are never kept: a store keeps
//!   only a blob's type for the check, and a blob may be as large as the per-file limit.
//!
//! What a step does and holds, beside what the reader holds (its copy of the pack, its index of
//! the entries and the bases its deltas still need, all bounded by [`Limits`]): it makes the
//! objects of the batch it returns, whose cost ([`Ingested::bytes`]) comes to at most the budget
//! unless the batch is one object alone; and it holds at most one object back for the next
//! step, when it did not fit the batch. An object's cost is what making it held: its bytes kept
//! and its size inflated, which the step made whether it keeps it or not; for a commit, a tree
//! or a tag that came whole, its size once more, the copy of its bytes it hands on; and for a
//! delta's result, the buffer [`zlib::deflate`] writes it into, of `zlib::deflate_bound` of
//! its size, held while the step copies the stream out of it and then freed. One thing a step
//! holds is not charged to it: while a delta is applied, its instructions inflated, the entry's
//! size, are held beside the base and the result, and freed once the result is made. A valid
//! delta can be several times longer than its result (an insert of one byte takes two), so this
//! is not within the result's cost; the first pass bounded it by the per-file limit
//! ([`Limits::max_object_bytes`]) and charged it to [`Limits::max_total_bytes`]. So a step's
//! work and memory are bounded by its budget, one object and one delta's instructions, however
//! far its objects inflate, beside the fixed working memory `flate2` allocates for itself.
//!
//! The reader, and with it the copy of the pack, is dropped as soon as the read ends: when a
//! step returns [`Next::Done`], or when any call fails, since the error stays. So a binding
//! whose host frees the [`Ingest`] itself only when it gets round to it (a garbage collector)
//! holds the pack no longer than the reading.

use super::read::Refused;
use super::{Encoding, Limits, Object, ReadError, Reader, Step};
use crate::object::{ObjectId, ObjectType};
use crate::zlib::{self, ZlibError};
use std::fmt;

/// Reads one pack for a store, a [`Batch`] at a time. It owns its [`Reader`], which owns a copy
/// of the pack, so a binding can keep it between calls.
///
/// After an error, every call to [`Ingest::step`], [`Ingest::give_base`] and
/// [`Ingest::no_base`] returns that error again. After [`Next::Done`], a step returns it again
/// with no objects, and an answer fails the read as one nobody asked for, as the reader's would.
pub struct Ingest {
    state: State,
}

/// Where a read is: reading, with its reader; or ended, the reader dropped.
#[expect(
    clippy::large_enum_variant,
    reason = "one per read; boxing the reader would add an allocation that aborts when it fails"
)]
enum State {
    Reading {
        reader: Reader,
        /// The object that did not fit the last batch, which starts the next.
        held: Option<Ingested>,
    },
    /// The read ended: every entry read, with the pack's count, or failed, with an error that
    /// stays. What it cost is kept for [`Ingest::charged`].
    Ended {
        end: Result<u32, IngestError>,
        charged: u64,
    },
}

/// What one step read: the objects ready to store, and what comes next.
#[derive(Debug, PartialEq, Eq)]
pub struct Batch {
    pub objects: Vec<Ingested>,
    pub next: Next,
}

/// What comes after a batch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    /// More objects: call [`Ingest::step`] again.
    More,
    /// A delta's base is not in the pack: answer with [`Ingest::give_base`] or
    /// [`Ingest::no_base`] before the next step, as [`Step::NeedBase`].
    NeedBase(ObjectId),
    /// Every entry is read: the pack's count of entries.
    Done(u32),
}

/// One object as a store keeps it. It owns its bytes, which the caller takes; it cannot be
/// cloned, for the reason [`Object`] cannot.
#[derive(Debug, PartialEq, Eq)]
pub struct Ingested {
    pub id: ObjectId,
    /// The object's size, inflated.
    pub size: usize,
    /// The object compressed, as the store keeps it: a whole entry's stream as it is in the
    /// pack, or the object deflated. Every vector of an `Ingested` has a capacity of its length,
    /// so a binding hands it to its host without a copy.
    pub z: Vec<u8>,
    /// How it arrived: whole, or as a delta, which is kept for packs sent later unless it makes
    /// its own base.
    pub arrival: Arrival,
    /// Its type, and for a commit, a tree or a tag its inflated bytes.
    pub content: Content,
}

/// How an object arrived in the pack, which says what its `z` is.
#[derive(Debug, PartialEq, Eq)]
pub enum Arrival {
    /// A whole entry: its `z` is the entry's own stream, never compressed again.
    Whole,
    /// A delta on another object, kept: its `z` is the object it makes, deflated.
    Delta(StoredDelta),
    /// A delta that makes its own base: nothing to reuse. Its `z` is the object deflated.
    OwnBase,
}

impl Arrival {
    /// The delta kept, if there is one.
    pub fn kept(&self) -> Option<&StoredDelta> {
        match self {
            Self::Delta(d) => Some(d),
            Self::Whole | Self::OwnBase => None,
        }
    }
}

/// The delta an object arrived as: its base's id, the delta's own size and the entry's zlib
/// stream, copied from the pack.
#[derive(Debug, PartialEq, Eq)]
pub struct StoredDelta {
    pub base: ObjectId,
    pub size: usize,
    pub z: Vec<u8>,
}

/// An object's type, with its inflated bytes for every type but a blob.
#[derive(Debug, PartialEq, Eq)]
pub enum Content {
    Blob,
    Commit(Vec<u8>),
    Tree(Vec<u8>),
    Tag(Vec<u8>),
}

impl Content {
    /// The object's type.
    pub fn kind(&self) -> ObjectType {
        match self {
            Self::Blob => ObjectType::Blob,
            Self::Commit(_) => ObjectType::Commit,
            Self::Tree(_) => ObjectType::Tree,
            Self::Tag(_) => ObjectType::Tag,
        }
    }

    /// The inflated bytes: `None` for a blob.
    pub fn data(&self) -> Option<&[u8]> {
        match self {
            Self::Blob => None,
            Self::Commit(data) | Self::Tree(data) | Self::Tag(data) => Some(data),
        }
    }
}

impl Ingested {
    /// What it costs a batch: its compressed bytes, its delta's, and its size inflated, twice
    /// for a commit, a tree or a tag that came whole, and for a delta's result the buffer it was
    /// deflated into. The step made the inflated bytes of every object, a blob's too, which it
    /// then dropped, so a blob that inflates far beyond its stream costs what inflating it did.
    /// A whole entry inflates into an allocation one byte larger than the object
    /// (`zlib::inflate_sized`), so a commit's, a tree's or a tag's bytes, which are handed on,
    /// are copied once more to one of their own size. A delta's result is deflated into one
    /// allocation of `zlib::deflate_bound` of its size, from which its stream is copied to one of
    /// its own length: while it is copied, the step holds the object, that buffer and the copy
    /// at once. Not counted: a delta's instructions inflated, held while the delta is applied and
    /// freed once its result is made, which the first pass bounded by the per-file limit and
    /// charged to the read's total (the module doc says why). `None` past the address space,
    /// which no object reaches.
    pub fn bytes(&self) -> Option<usize> {
        let delta = self.arrival.kept().map_or(0, |d| d.z.len());
        let (copied, deflating) = match self.arrival {
            Arrival::Whole => (self.content.data().map_or(0, <[u8]>::len), 0),
            Arrival::Delta(_) | Arrival::OwnBase => (0, zlib::deflate_bound(self.size)?),
        };

        self.z
            .len()
            .checked_add(delta)?
            .checked_add(self.size)?
            .checked_add(copied)?
            .checked_add(deflating)
    }
}

/// Why a pack could not be read for a store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestError {
    /// The reader refused the pack or the base given. This error is the reader's, as it is: its
    /// code, cause, message and source are the reader's error's.
    Read(ReadError),
    /// zlib could not compress the object `id`, a delta's result. It does not for data in
    /// memory, but its API can say so.
    Deflate { id: ObjectId, error: ZlibError },
    /// No memory could be had for `size` bytes for the object `id`: its compressed bytes, its
    /// delta's, or its place in the batch.
    OutOfMemory { size: usize, id: ObjectId },
}

impl IngestError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged; for [`IngestError::Read`], the reader's error's.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Read(error) => error.code(),
            Self::Deflate { .. } => "ingest.deflate",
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
            Self::Deflate { id, error } => write!(f, "object {id}: {error}"),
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
            Self::Deflate { error, .. } => Some(error),
            Self::OutOfMemory { .. } => None,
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
            Self::Deflate { error, .. } => Some(error.code()),
            Self::OutOfMemory { .. } => None,
        }
    }

    fn is_limit(&self) -> bool {
        match self {
            Self::Read(error) => error.is_limit(),
            Self::Deflate { .. } | Self::OutOfMemory { .. } => false,
        }
    }
    fn blame(&self) -> crate::Blame {
        match self {
            Self::Read(error) => crate::CodedError::blame(error),
            Self::Deflate { .. } | Self::OutOfMemory { .. } => crate::Blame::Host,
        }
    }
}

impl Ingest {
    /// Checks `pack` against `limits` and finds its entries, as [`Reader::new`] does, which
    /// copies it. A pack the reader refuses ends the read at once: the first step returns
    /// [`IngestError::Read`] with the reader's error, and [`Ingest::charged`] says what the
    /// first pass had cost before it refused, so that a caller debits the work done whether the
    /// pack was read or refused.
    pub fn new(pack: &[u8], limits: Limits) -> Self {
        let state = match Reader::new_charged(pack, limits) {
            Ok(reader) => State::Reading { reader, held: None },
            Err(Refused { error, charged }) => State::Ended {
                end: Err(IngestError::Read(error)),
                charged,
            },
        };

        Self { state }
    }

    /// [`Ingest::new`] for a pack of `len` bytes that is not in this program's memory to lend as
    /// a slice, as a WebAssembly binding's pack lies in JavaScript's: `fill` writes it into the
    /// reader's copy, a slice of `len` bytes. The copy is made by the reader all the same, so a
    /// binding hands the pack over in one copy rather than two (its own, then the reader's). As
    /// [`Ingest::new`] does before it copies, the length is checked against
    /// [`Limits::max_pack_bytes`] and the room for the copy found before `fill` is called; a pack
    /// refused there is never filled, and the first step returns the refusal. `len` is a `u64`, so
    /// that a pack longer than a `usize` holds (4 GiB or more on wasm32) is refused for its length
    /// as [`Ingest::new`] refuses a pack over its limit.
    pub fn new_filled(len: u64, limits: Limits, fill: impl FnOnce(&mut [u8])) -> Self {
        let state = match Reader::new_filled(len, limits, fill) {
            Ok(reader) => State::Reading { reader, held: None },
            Err(Refused { error, charged }) => State::Ended {
                end: Err(IngestError::Read(error)),
                charged,
            },
        };

        Self { state }
    }

    /// Reads on and returns the objects made ready, until their cost ([`Ingested::bytes`])
    /// reaches `budget`, a base is needed, or the pack ends. A batch's cost is at most `budget`,
    /// unless it is one object alone: an object that would take a batch over `budget` is held
    /// back to start the next one, and an object that costs more than `budget` comes in a batch
    /// of its own. A budget of 0 gives one object a batch.
    ///
    /// # Errors
    ///
    /// The [`IngestError`] the read fails with: the reader's, or memory for an object's bytes
    /// that cannot be had. The objects the step had read are dropped with it: a read that
    /// fails stores nothing more.
    pub fn step(&mut self, budget: usize) -> Result<Batch, IngestError> {
        let result = match &mut self.state {
            State::Reading { reader, held } => Self::batch(reader, held, budget),
            State::Ended { end, .. } => {
                return end.map(|count| Batch {
                    objects: Vec::new(),
                    next: Next::Done(count),
                });
            }
        };

        match &result {
            Ok(Batch {
                next: Next::Done(count),
                ..
            }) => self.end(Ok(*count)),
            Ok(Batch {
                next: Next::More | Next::NeedBase(_),
                ..
            }) => {}
            Err(error) => self.end(Err(*error)),
        }

        result
    }

    /// Answers [`Next::NeedBase`], as [`Reader::give_base`] does.
    ///
    /// # Errors
    ///
    /// The [`IngestError`] the read fails with, as [`Reader::give_base`] says, or the error it
    /// had already failed with.
    pub fn give_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), IngestError> {
        self.sticky(|reader| reader.give_base(kind, data))
    }

    /// [`Ingest::give_base`] for a base of `len` bytes that is not in this program's memory to
    /// lend as a slice, as a WebAssembly binding's base lies in JavaScript's: as
    /// [`Ingest::new_filled`] is to [`Ingest::new`]. The checks that need only the length (that a
    /// base was asked for, [`Limits::max_total_bytes`] and the room beside the bases held) are
    /// made before the reader reserves its copy, so a base they refuse is never copied, however
    /// long; then `fill` writes the base into the copy, `len` bytes, which is hashed and kept.
    /// The checks, their order and the answers are [`Ingest::give_base`]'s.
    ///
    /// # Errors
    ///
    /// As [`Ingest::give_base`].
    pub fn give_base_filled(
        &mut self,
        kind: ObjectType,
        len: u64,
        fill: impl FnOnce(&mut [u8]),
    ) -> Result<(), IngestError> {
        self.sticky(|reader| reader.give_base_filled(kind, len, fill))
    }

    /// Answers [`Next::NeedBase`]: there is no such object, as [`Reader::no_base`] says.
    ///
    /// # Errors
    ///
    /// The [`IngestError`] the read fails with, as [`Reader::no_base`] says, or the error it had
    /// already failed with.
    pub fn no_base(&mut self) -> Result<(), IngestError> {
        self.sticky(Reader::no_base)
    }

    /// The bytes this read has cost so far, as [`Reader::charged`] counts them.
    pub fn charged(&self) -> u64 {
        match &self.state {
            State::Reading { reader, .. } => reader.charged(),
            State::Ended { charged, .. } => *charged,
        }
    }

    /// The length of the copy of the pack this read holds: 0 once the read has ended and the
    /// reader is dropped. A binding tells its host's collector about it.
    pub fn pack_len(&self) -> usize {
        match &self.state {
            State::Reading { reader, .. } => reader.pack().len(),
            State::Ended { .. } => 0,
        }
    }

    /// Runs `call`, an answer to a question, on the reader unless the read has ended, and ends
    /// the read if it fails. Once every entry is read nothing is asked, so an answer then is
    /// one nobody asked for, and fails the read, as the reader would.
    fn sticky(
        &mut self,
        call: impl FnOnce(&mut Reader) -> Result<(), ReadError>,
    ) -> Result<(), IngestError> {
        let result = match &mut self.state {
            State::Reading { reader, .. } => call(reader).map_err(IngestError::Read),
            State::Ended { end, .. } => end.and(Err(IngestError::Read(ReadError::UnaskedBase))),
        };

        if let Err(error) = result {
            self.end(Err(error));
        }

        result
    }

    /// Ends the read with `end`, dropping the reader and its copy of the pack. Every error
    /// stays: an error of this module's own leaves the reader past an object it never handed
    /// on, and the reader's own errors stay in it.
    fn end(&mut self, end: Result<u32, IngestError>) {
        let charged = self.charged();

        self.state = State::Ended { end, charged };
    }

    fn batch(
        reader: &mut Reader,
        held: &mut Option<Ingested>,
        budget: usize,
    ) -> Result<Batch, IngestError> {
        let mut objects: Vec<Ingested> = Vec::new();
        let mut bytes = 0usize;

        loop {
            let object = match held.take() {
                Some(object) => object,
                None => match reader.next()? {
                    Step::Object(object) => Self::ingested(reader, object)?,
                    Step::NeedBase(id) => {
                        return Ok(Batch {
                            objects,
                            next: Next::NeedBase(id),
                        });
                    }
                    Step::Done(count) => {
                        return Ok(Batch {
                            objects,
                            next: Next::Done(count),
                        });
                    }
                },
            };
            let total = object
                .bytes()
                .and_then(|n| bytes.checked_add(n))
                .filter(|&total| total <= budget);

            match total {
                Some(total) => {
                    push(&mut objects, object)?;
                    bytes = total;

                    if bytes == budget {
                        return Ok(Batch {
                            objects,
                            next: Next::More,
                        });
                    }
                }
                // Over the budget alone: a batch of its own.
                None if objects.is_empty() => {
                    push(&mut objects, object)?;

                    return Ok(Batch {
                        objects,
                        next: Next::More,
                    });
                }
                None => {
                    *held = Some(object);

                    return Ok(Batch {
                        objects,
                        next: Next::More,
                    });
                }
            }
        }
    }

    /// What the store keeps of `object`. The reader's inflated bytes are moved into it, or for
    /// a blob dropped here.
    fn ingested(reader: &Reader, object: Object) -> Result<Ingested, IngestError> {
        let Object {
            id,
            kind,
            data,
            encoding,
        } = object;
        let size = data.len();
        let (z, arrival) = match encoding {
            Some(Encoding::Whole(z)) => (Self::copied(reader, z, id)?, Arrival::Whole),
            Some(Encoding::Delta(d)) => {
                let delta = StoredDelta {
                    base: d.base,
                    size: d.size,
                    z: Self::copied(reader, d.z, id)?,
                };

                (deflated(&data, id)?, Arrival::Delta(delta))
            }
            // A delta that makes its own base: its result was never compressed.
            None => (deflated(&data, id)?, Arrival::OwnBase),
        };
        let content = match kind {
            ObjectType::Blob => Content::Blob,
            ObjectType::Commit => Content::Commit(exact(data, id)?),
            ObjectType::Tree => Content::Tree(exact(data, id)?),
            ObjectType::Tag => Content::Tag(exact(data, id)?),
        };

        Ok(Ingested {
            id,
            size,
            z,
            arrival,
            content,
        })
    }

    /// A copy of the range `z` of the reader's pack, the object `id`'s, in an allocation that may
    /// fail.
    fn copied(
        reader: &Reader,
        z: std::ops::Range<usize>,
        id: ObjectId,
    ) -> Result<Vec<u8>, IngestError> {
        let len = z.len();
        let bytes = reader
            .pack()
            .get(z)
            .ok_or(IngestError::Read(ReadError::Invariant(
                "an encoding's range outside the pack",
            )))?;
        let mut out = Vec::new();

        out.try_reserve_exact(len)
            .map_err(|_| IngestError::OutOfMemory { size: len, id })?;
        out.extend_from_slice(bytes);

        Ok(out)
    }
}

/// `bytes`, the object `id`'s, in a vector whose capacity is its length: as it is if it is
/// already, or copied into one, an allocation that may fail. A binding hands such a vector to
/// its host as it is (napi's `Uint8Array::new` shrinks one with room to spare, a copy that
/// aborts when memory runs out).
fn exact(bytes: Vec<u8>, id: ObjectId) -> Result<Vec<u8>, IngestError> {
    if bytes.capacity() == bytes.len() {
        return Ok(bytes);
    }

    let mut out = Vec::new();

    out.try_reserve_exact(bytes.len())
        .map_err(|_| IngestError::OutOfMemory {
            size: bytes.len(),
            id,
        })?;
    out.extend_from_slice(&bytes);

    Ok(out)
}

/// `data`, the object `id`, deflated at level 2, in a vector whose capacity is its length.
fn deflated(data: &[u8], id: ObjectId) -> Result<Vec<u8>, IngestError> {
    let z = zlib::deflate(data).map_err(|error| match error {
        ZlibError::OutOfMemory { size } => IngestError::OutOfMemory { size, id },
        ZlibError::Corrupt
        | ZlibError::Truncated
        | ZlibError::TooLarge { .. }
        | ZlibError::WrongSize { .. }
        | ZlibError::Deflate
        | ZlibError::Invariant => IngestError::Deflate { id, error },
    })?;

    exact(z, id)
}

/// Adds `object` to `objects`, growing it as a vector does, fallibly.
fn push(objects: &mut Vec<Ingested>, object: Ingested) -> Result<(), IngestError> {
    objects
        .try_reserve(1)
        .map_err(|_| IngestError::OutOfMemory {
            size: objects
                .len()
                .checked_add(1)
                .map_or(usize::MAX, |n| n.saturating_mul(size_of::<Ingested>())),
            id: object.id,
        })?;
    objects.push(object);

    Ok(())
}
