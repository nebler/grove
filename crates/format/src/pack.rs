mod cache;
mod errors;
mod finish;
mod head;
mod inflate;
mod rebuild;
mod stream;

pub use errors::{At, IngestError, ReadError};
pub use stream::{
    BASE_BYTES, Batch, Content, Counts, DeltaBase, Ingested, Limits, Next, READ_BYTES, Stream,
};

use crate::object::ObjectType;

const HEADER: usize = 12;

const TRAILER: usize = 20;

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
