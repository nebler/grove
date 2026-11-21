mod ingest;
mod read;

pub use ingest::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Next, StoredDelta};
pub use read::{At, BASE_BYTES, Delta, Encoding, Limits, Object, ReadError, Reader, Step};

use crate::object::ObjectType;

const OFS_DELTA: u8 = 6;

const REF_DELTA: u8 = 7;

fn number_type(number: u8) -> Option<ObjectType> {
    match number {
        1 => Some(ObjectType::Commit),
        2 => Some(ObjectType::Tree),
        3 => Some(ObjectType::Blob),
        4 => Some(ObjectType::Tag),
        _ => None,
    }
}
