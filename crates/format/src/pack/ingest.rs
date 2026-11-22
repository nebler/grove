use super::read::{DeltaBase, ReadStep, Refused, bytes_of};
use super::{Limits, Object, ReadError, Reader, Step};
use crate::object::{ObjectId, ObjectType};
use std::fmt;
use std::ops::Range;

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
        ids: Vec<ObjectId>,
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

impl Ingest {
    pub fn new(pack: &[u8], limits: Limits) -> Self {
        let state = match Reader::new_charged(pack, limits, true) {
            Ok(reader) => match room_for_ids(&reader) {
                Ok(ids) => State::Reading {
                    reader,
                    held: None,
                    ids,
                },
                Err(error) => State::Ended {
                    end: Err(IngestError::Read(error)),
                    charged: reader.charged(),
                    peak_base_bytes: 0,
                },
            },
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
            State::Reading { reader, held, ids } => Self::batch(pack, reader, held, ids, budget),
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
            State::Reading { reader, held, ids } => {
                let bytes = reader
                    .bytes()?
                    .checked_add(ids.capacity().checked_mul(size_of::<ObjectId>())?)?;

                match held {
                    Some(object) => bytes.checked_add(object.bytes()?),
                    None => Some(bytes),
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
        ids: &mut Vec<ObjectId>,
        budget: usize,
    ) -> Result<Batch, IngestError> {
        let mut objects: Vec<Ingested> = Vec::new();
        let mut bytes = 0usize;

        reader.check_pack(pack)?;

        let mut decoder = None;

        loop {
            let object = match held.take() {
                Some(object) => object,
                None => {
                    let object = match reader.next_ingest(pack, &mut decoder)? {
                        ReadStep::WholeBlob { id, size, entry } => Ingested {
                            id,
                            size,
                            entry,
                            base: None,
                            content: Content::Blob,
                        },
                        ReadStep::Resolved {
                            object,
                            entry,
                            base,
                        } => Self::ingested(object, entry, base)?,
                        ReadStep::Full(Step::Object(_)) => {
                            return Err(IngestError::Read(ReadError::Invariant(
                                "a reader step gave an object without its entry",
                            )));
                        }
                        ReadStep::Full(Step::NeedBase(id)) => {
                            return Ok(Batch {
                                objects,
                                next: Next::NeedBase(id),
                            });
                        }
                        ReadStep::Full(Step::Done(count)) => {
                            no_duplicates(ids)?;

                            return Ok(Batch {
                                objects,
                                next: Next::Done(count),
                            });
                        }
                    };

                    remember(ids, object.id)?;
                    object
                }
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
        object: Object,
        entry: Range<usize>,
        base: Option<DeltaBase>,
    ) -> Result<Ingested, IngestError> {
        let Object { id, kind, data, .. } = object;

        if base == Some(DeltaBase::Id(id)) {
            return Err(IngestError::Duplicate(id));
        }

        Ok(Ingested {
            id,
            size: data.len(),
            entry,
            base,
            content: Content::of(kind, data),
        })
    }
}

fn room_for_ids(reader: &Reader) -> Result<Vec<ObjectId>, ReadError> {
    let count = usize::try_from(reader.count()).unwrap_or(usize::MAX);
    let mut ids = Vec::new();

    ids.try_reserve_exact(count)
        .map_err(|_| ReadError::OutOfMemory {
            size: bytes_of::<ObjectId>(count),
            at: None,
        })?;

    Ok(ids)
}

fn remember(ids: &mut Vec<ObjectId>, id: ObjectId) -> Result<(), IngestError> {
    if ids.len() == ids.capacity() {
        return Err(IngestError::Read(ReadError::Invariant(
            "more objects than the pack counts",
        )));
    }

    ids.push(id);

    Ok(())
}

fn no_duplicates(ids: &mut [ObjectId]) -> Result<(), IngestError> {
    ids.sort_unstable();

    match ids.windows(2).find(|pair| pair.first() == pair.get(1)) {
        Some([id, ..]) => Err(IngestError::Duplicate(*id)),
        Some([]) | None => Ok(()),
    }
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
