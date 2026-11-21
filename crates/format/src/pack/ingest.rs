//! Reading a push's pack for a store: what the store keeps of each object, in batches.
//!
//! [`Reader`] hands on each object inflated, with where its compressed bytes are in the pack.
//! A store keeps something else: each object compressed, the delta it arrived as (so packs sent
//! later can reuse it), and only for a commit, a tree or a tag the inflated bytes, which the
//! check of a ref move walks before anything is read back. [`Ingest`] turns the one into the
//! other, and hands the objects on in batches whose size the caller chooses, so that one batch
//! fills one of the store's transactions and a binding blocks its host for one batch at a time.
//!
//! For each object it gives what the store's sink (`packages/store/src/format/ingest.ts`) keeps:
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
//! The caller hands the same pack to [`Ingest::new`] and to every step; nothing keeps it.
//!
//! What a step does and holds, beside what the reader holds (its index of the entries and the bases its deltas still need, all bounded by [`Limits`]): it makes the
//! objects of the batch it returns, whose cost ([`Ingested::bytes`]) comes to at most the budget
//! unless the batch is one object alone; and it holds at most one object back for the next
//! step, when it did not fit the batch. An object's cost is what making it held: its bytes kept
//! and its size inflated, including bodies the step drops. For a delta's result it also counts
//! the buffer [`zlib::deflate`] writes it into, of `zlib::deflate_bound` of
//! its size, held while the step copies the stream out of it and then freed. One thing a step
//! holds is not charged to it: while a delta is applied, its instructions inflated, the entry's
//! size, are held beside the base and the result, and freed once the result is made. A valid
//! delta can be several times longer than its result (an insert of one byte takes two), so this
//! is not within the result's cost; the first pass bounded it by the per-file limit
//! ([`Limits::max_object_bytes`]) and charged it to [`Limits::max_total_bytes`]. So a step's
//! work and memory are bounded by its budget, one object and one delta's instructions, however
//! far its objects inflate, beside the fixed working memory `flate2` allocates for itself.
//!
//! The reader is dropped as soon as the read ends: when a step returns [`Next::Done`], or when
//! any call fails, since the error stays. So a binding whose host frees the [`Ingest`] itself
//! only when it gets round to it (a garbage collector) holds the reader's index no longer than
//! the reading.

use super::read::ReadStep;
use super::read::Refused;
use super::{Encoding, Limits, Object, ReadError, Reader, Step};
use crate::object::{ObjectId, ObjectType};
use crate::zlib::{self, ZlibError};
use flate2::Compress;
use std::fmt;

/// Reads one pack for a store, a [`Batch`] at a time. It borrows nothing, so a binding can keep
/// it between calls.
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
    /// stays. What it cost is kept for [`Ingest::charged`], and the bases it held at most for
    /// [`Ingest::peak_base_bytes`].
    Ended {
        end: Result<u32, IngestError>,
        charged: u64,
        peak_base_bytes: usize,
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
    /// What it costs a batch: its compressed bytes, its delta's, and its inflated size. The
    /// inflated size also counts for a blob whose body was only read during indexing. A delta's
    /// result also costs the buffer it was deflated into, held while its stream is copied to
    /// exact size. The delta's instructions are freed once applied and are charged to the read's
    /// total. Returns `None` if the sum exceeds the address space.
    pub fn bytes(&self) -> Option<usize> {
        let delta = self.arrival.kept().map_or(0, |d| d.z.len());
        let deflating = match self.arrival {
            Arrival::Whole => 0,
            Arrival::Delta(_) | Arrival::OwnBase => zlib::deflate_bound(self.size)?,
        };

        self.z
            .len()
            .checked_add(delta)?
            .checked_add(self.size)?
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

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Read(error) => crate::CodedError::blame(error),
            Self::Deflate { .. } | Self::OutOfMemory { .. } => crate::Blame::Host,
        }
    }
}

impl Ingest {
    /// Checks `pack` against `limits` and finds its entries, as [`Reader::new`] does. A pack the reader refuses ends the read at once: the first step returns
    /// [`IngestError::Read`] with the reader's error, and [`Ingest::charged`] says what the
    /// first pass had cost before it refused, so that a caller debits the work done whether the
    /// pack was read or refused.
    pub fn new(pack: &[u8], limits: Limits) -> Self {
        let state = match Reader::new_charged(pack, limits, true) {
            Ok(reader) => State::Reading { reader, held: None },
            Err(Refused { error, charged }) => State::Ended {
                end: Err(IngestError::Read(error)),
                charged,
                peak_base_bytes: 0,
            },
        };

        Self { state }
    }

    /// Reads on in `pack`, the bytes [`Ingest::new`] checked, and returns the objects made ready, until their cost ([`Ingested::bytes`])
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
    pub fn step(&mut self, pack: &[u8], budget: usize) -> Result<Batch, IngestError> {
        let result = match &mut self.state {
            State::Reading { reader, held } => Self::batch(pack, reader, held, budget),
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

    /// The most bytes of delta bases held at once, as [`Reader::peak_base_bytes`] counts them.
    pub fn peak_base_bytes(&self) -> usize {
        match &self.state {
            State::Reading { reader, .. } => reader.peak_base_bytes(),
            State::Ended {
                peak_base_bytes, ..
            } => *peak_base_bytes,
        }
    }

    /// Heap bytes retained between calls, including the index, queues, base
    /// bodies and the object carried into the next batch. The base map's nodes are excluded.
    /// Returns `None` if the sum exceeds the address space.
    pub fn bytes(&self) -> Option<usize> {
        match &self.state {
            State::Reading { reader, held } => {
                let bytes = reader.bytes()?;

                if let Some(object) = held {
                    bytes
                        .checked_add(object.z.capacity())?
                        .checked_add(object.arrival.kept().map_or(0, |d| d.z.capacity()))?
                        .checked_add(object.content.data().map_or(0, <[u8]>::len))
                } else {
                    Some(bytes)
                }
            }
            State::Ended { .. } => Some(0),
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

    /// Ends the read with `end`, dropping the reader. Every error
    /// stays: an error of this module's own leaves the reader past an object it never handed
    /// on, and the reader's own errors stay in it.
    fn end(&mut self, end: Result<u32, IngestError>) {
        let charged = self.charged();
        let peak_base_bytes = self.peak_base_bytes();

        self.state = State::Ended {
            end,
            charged,
            peak_base_bytes,
        };
    }

    fn batch(
        pack: &[u8],
        reader: &mut Reader,
        held: &mut Option<Ingested>,
        budget: usize,
    ) -> Result<Batch, IngestError> {
        let mut objects: Vec<Ingested> = Vec::new();
        let mut bytes = 0usize;

        // A step may hand out only the object held back from the last one, and read nothing.
        reader.check_pack(pack)?;

        // The codecs are scratch for this step. An idle reader holds neither.
        let mut decoder = None;
        let mut encoder = None;

        loop {
            let object = match held.take() {
                Some(object) => object,
                None => match reader.next_ingest(pack, &mut decoder)? {
                    ReadStep::WholeBlob { id, size, z } => Ingested {
                        id,
                        size,
                        z: copied(pack, z, id)?,
                        arrival: Arrival::Whole,
                        content: Content::Blob,
                    },
                    ReadStep::Full(Step::Object(object)) => {
                        Self::ingested(pack, object, &mut encoder)?
                    }
                    ReadStep::Full(Step::NeedBase(id)) => {
                        return Ok(Batch {
                            objects,
                            next: Next::NeedBase(id),
                        });
                    }
                    ReadStep::Full(Step::Done(count)) => {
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
    fn ingested(
        pack: &[u8],
        object: Object,
        encoder: &mut Option<Compress>,
    ) -> Result<Ingested, IngestError> {
        let Object {
            id,
            kind,
            data,
            encoding,
        } = object;
        let size = data.len();
        let (z, arrival) = match encoding {
            Some(Encoding::Whole(z)) => (copied(pack, z, id)?, Arrival::Whole),
            Some(Encoding::Delta(d)) => {
                let delta = StoredDelta {
                    base: d.base,
                    size: d.size,
                    z: copied(pack, d.z, id)?,
                };

                (
                    deflated(encoder.get_or_insert_with(zlib::compressor), &data, id)?,
                    Arrival::Delta(delta),
                )
            }
            // A delta that makes its own base: its result was never compressed.
            None => (
                deflated(encoder.get_or_insert_with(zlib::compressor), &data, id)?,
                Arrival::OwnBase,
            ),
        };
        let content = match kind {
            ObjectType::Blob => Content::Blob,
            ObjectType::Commit => Content::Commit(data),
            ObjectType::Tree => Content::Tree(data),
            ObjectType::Tag => Content::Tag(data),
        };

        Ok(Ingested {
            id,
            size,
            z,
            arrival,
            content,
        })
    }
}

/// A copy of the range `z` of `pack`, the object `id`'s, in an allocation that may fail.
fn copied(pack: &[u8], z: std::ops::Range<usize>, id: ObjectId) -> Result<Vec<u8>, IngestError> {
    let len = z.len();
    let bytes = pack.get(z).ok_or(IngestError::Read(ReadError::Invariant(
        "an encoding's range outside the pack",
    )))?;
    let mut out = Vec::new();

    out.try_reserve_exact(len)
        .map_err(|_| IngestError::OutOfMemory { size: len, id })?;
    out.extend_from_slice(bytes);

    Ok(out)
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
fn deflated(encoder: &mut Compress, data: &[u8], id: ObjectId) -> Result<Vec<u8>, IngestError> {
    let z = zlib::deflate_with(encoder, data).map_err(|error| match error {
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
