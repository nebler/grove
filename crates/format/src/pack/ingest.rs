use super::read::ReadStep;
use super::read::Refused;
use super::{Encoding, Limits, Object, ReadError, Reader, Step};
use crate::object::{ObjectId, ObjectType};
use crate::zlib::{self, ZlibError};
use flate2::Compress;
use std::fmt;

pub struct Ingest {
    state: State,
}

#[expect(
    clippy::large_enum_variant,
    reason = "one per read; boxing the reader would add an allocation that aborts when it fails"
)]
enum State {
    Reading {
        reader: Reader,
        held: Option<Ingested>,
    },
    Ended {
        end: Result<u32, IngestError>,
        charged: u64,
        peak_base_bytes: usize,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub struct Batch {
    pub objects: Vec<Ingested>,
    pub next: Next,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    More,
    NeedBase(ObjectId),
    Done(u32),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Ingested {
    pub id: ObjectId,
    pub size: usize,
    pub z: Vec<u8>,
    pub arrival: Arrival,
    pub content: Content,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Arrival {
    Whole,
    Delta(StoredDelta),
    OwnBase,
}

impl Arrival {
    pub fn kept(&self) -> Option<&StoredDelta> {
        match self {
            Self::Delta(d) => Some(d),
            Self::Whole | Self::OwnBase => None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct StoredDelta {
    pub base: ObjectId,
    pub size: usize,
    pub z: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Content {
    Blob,
    Commit(Vec<u8>),
    Tree(Vec<u8>),
    Tag(Vec<u8>),
}

impl Content {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestError {
    Read(ReadError),
    Deflate { id: ObjectId, error: ZlibError },
    OutOfMemory { size: usize, id: ObjectId },
}

impl IngestError {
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

    pub fn give_base(&mut self, kind: ObjectType, data: &[u8]) -> Result<(), IngestError> {
        self.sticky(|reader| reader.give_base(kind, data))
    }

    pub fn no_base(&mut self) -> Result<(), IngestError> {
        self.sticky(Reader::no_base)
    }

    pub fn charged(&self) -> u64 {
        match &self.state {
            State::Reading { reader, .. } => reader.charged(),
            State::Ended { charged, .. } => *charged,
        }
    }

    pub fn peak_base_bytes(&self) -> usize {
        match &self.state {
            State::Reading { reader, .. } => reader.peak_base_bytes(),
            State::Ended {
                peak_base_bytes, ..
            } => *peak_base_bytes,
        }
    }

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

        reader.check_pack(pack)?;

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

fn with_no_spare_capacity(bytes: Vec<u8>, id: ObjectId) -> Result<Vec<u8>, IngestError> {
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

    with_no_spare_capacity(z, id)
}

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
