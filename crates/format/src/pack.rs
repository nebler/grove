//! Packfiles: many objects in one file, some of them stored as deltas against others.
//!
//! ```text
//! PACK <version: 4 bytes> <count: 4 bytes>     version 2 (git writes) or 3, big-endian
//! <entry> * count
//! <SHA-1 of every byte before it: 20 bytes>
//! ```
//!
//! An entry is a header, then for a delta where its base is, then a zlib stream:
//!
//! ```text
//! 1tttssss 1sssssss ... 0sssssss   type in 3 bits; the size of what the stream makes, 4 bits
//!                                  then 7 a byte, lowest first; a high bit set means "more"
//! type 1-4                         a whole commit, tree, blob or tag
//! type 6, ofs-delta                then how far back its base's entry starts: 7 bits a byte,
//!                                  highest first, each byte after the first adding 1 first
//! type 7, ref-delta                then its base's id, 20 bytes
//! ```
//!
//! A delta's base may be another delta. A ref-delta's base need not be in the pack at all: git
//! sends "thin" packs, whose bases the receiver already has.
//!
//! [`Reader`] resolves entries. [`Ingest`] batches them in the form the store keeps.

mod ingest;
mod read;

pub use ingest::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Next, StoredDelta};
pub use read::{At, BASE_BYTES, Delta, Encoding, Limits, Object, ReadError, Reader, Step};

use crate::object::ObjectType;

/// The entry type of an ofs-delta: its base is named by where it is in the pack.
const OFS_DELTA: u8 = 6;

/// The entry type of a ref-delta: its base is named by its id.
const REF_DELTA: u8 = 7;

/// The object type an entry type stands for: `None` for a delta and for 0 and 5, which git
/// reserves.
fn number_type(number: u8) -> Option<ObjectType> {
    match number {
        1 => Some(ObjectType::Commit),
        2 => Some(ObjectType::Tree),
        3 => Some(ObjectType::Blob),
        4 => Some(ObjectType::Tag),
        _ => None,
    }
}
