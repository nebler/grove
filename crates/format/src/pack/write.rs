//! Writing the packs grove sends. Objects and deltas are stored compressed, so a pack is their
//! zlib streams with a header each, between the pack's header and its checksum. Nothing is
//! inflated or compressed here, and the streams are not copied: the writer makes the headers and
//! the caller sends each stream it already holds right after its header.

use super::{OFS_DELTA, REF_DELTA, type_number};
use crate::object::{ObjectId, ObjectType};
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;
use std::fmt;

/// One entry of a pack to write. The zlib stream borrows from wherever the caller keeps it
/// (`'a`): a store's rows, or a pack it read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entry<'a> {
    /// A whole object: `size` is its content's, `z` its content compressed.
    Whole {
        id: ObjectId,
        kind: ObjectType,
        size: usize,
        z: &'a [u8],
    },
    /// The object `id` as a delta against `base`: `size` is the delta's, `z` the delta
    /// compressed.
    Delta {
        id: ObjectId,
        base: ObjectId,
        size: usize,
        z: &'a [u8],
    },
}

/// Why an entry could not be written, or a pack finished.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteError {
    /// The header promised `promised` entries and `written` were written.
    WrongCount { promised: u32, written: u64 },
    /// An entry past the `promised` the header gave.
    TooManyEntries { promised: u32 },
    /// The writer's own invariant broke: `what` says which. No input reaches it; it is an error
    /// rather than a panic, or a pack with a wrong offset in it, all the same.
    Invariant(&'static str),
}

impl WriteError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
    pub fn code(&self) -> &'static str {
        match *self {
            Self::WrongCount { .. } => "pack.wrong_count",
            Self::TooManyEntries { .. } => "pack.too_many_entries",
            Self::Invariant(_) => "pack.write_invariant",
        }
    }
}

impl fmt::Display for WriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::WrongCount { promised, written } => {
                write!(f, "pack: promised {promised} objects, wrote {written}")
            }
            Self::TooManyEntries { promised } => {
                write!(f, "pack: promised {promised} objects, given more")
            }
            Self::Invariant(what) => write!(f, "the pack writer is broken: {what}"),
        }
    }
}

impl std::error::Error for WriteError {}

// None of these wraps another error, and none is a limit the caller set.
impl crate::CodedError for WriteError {
    fn code(&self) -> &'static str {
        WriteError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        false
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::WrongCount { .. } | Self::TooManyEntries { .. } | Self::Invariant(_) => {
                crate::Blame::Host
            }
        }
    }
}

/// Writes a pack a piece at a time: [`Writer::new`] gives the header, [`Writer::entry`] each
/// entry's bytes and [`Writer::finish`] the checksum. The caller sends each piece on as it
/// comes, so the pack is never held whole.
///
/// An entry's header is written into an array on the stack, at most 30 bytes, a size the
/// format fixes. The writer's one allocation is its map of offsets, which the standard
/// library cannot grow fallibly, of one item for each entry, at most the count the caller
/// promised: AGENTS.md's exception for bookkeeping that the caller's count bounds.
pub struct Writer {
    sha: Sha1,
    /// Where each entry written so far starts, when ofs-deltas are allowed. A `BTreeMap`, as the
    /// reader's maps are: the ids are the caller's, and no order of them is behaviour.
    offsets: BTreeMap<ObjectId, u64>,
    ofs: bool,
    at: u64,
    promised: u32,
    written: u64,
}

impl Writer {
    /// A writer of a pack of `count` entries, and the pack's header. A delta whose base was
    /// written earlier in this pack is an ofs-delta when `ofs` is set (the client said it takes
    /// them); otherwise it names its base (a ref-delta), which the caller guarantees is in the
    /// pack or, for a thin pack, on the client.
    pub fn new(count: u32, ofs: bool) -> (Self, [u8; 12]) {
        let mut header = [0u8; 12];
        let mut sha = Sha1::new();

        header[..4].copy_from_slice(b"PACK");
        header[4..8].copy_from_slice(&2u32.to_be_bytes());
        header[8..].copy_from_slice(&count.to_be_bytes());
        sha.update(header);

        let writer = Self {
            sha,
            offsets: BTreeMap::new(),
            ofs,
            at: 12,
            promised: count,
            written: 0,
        };

        (writer, header)
    }

    /// The next entry: the header this writer makes for it, and its zlib stream, which is the
    /// caller's and is not copied. The caller sends both, in the order [`EntryBytes::parts`]
    /// gives them, with nothing between them and before the next entry: the writer has already
    /// hashed both and counted them in the offsets of the entries after it.
    ///
    /// # Errors
    ///
    /// [`WriteError::TooManyEntries`] for an entry past the count the header promised. It is
    /// refused before anything is hashed or kept, so the pack can still be finished.
    pub fn entry<'a>(&mut self, e: &Entry<'a>) -> Result<EntryBytes<'a>, WriteError> {
        if self.written >= u64::from(self.promised) {
            return Err(WriteError::TooManyEntries {
                promised: self.promised,
            });
        }

        let mut header = Header {
            bytes: [0; MAX_HEADER],
            len: 0,
        };
        let (id, stream) = match *e {
            Entry::Whole { id, kind, size, z } => {
                size_header(&mut header, type_number(kind), size)?;
                (id, z)
            }
            // The base was written at an earlier offset, so the distance back to it is never
            // `None`; if it were, a ref-delta would still be right.
            Entry::Delta { id, base, size, z } => {
                match self
                    .offsets
                    .get(&base)
                    .and_then(|&base_at| self.at.checked_sub(base_at))
                {
                    Some(back) => {
                        size_header(&mut header, OFS_DELTA, size)?;
                        distance(&mut header, back)?;
                    }
                    None => {
                        size_header(&mut header, REF_DELTA, size)?;
                        header.extend(&base.0)?;
                    }
                }

                (id, z)
            }
        };

        self.sha.update(header.bytes());
        self.sha.update(stream);

        if self.ofs {
            self.offsets.insert(id, self.at);
        }

        // `usize` is at most 64 bits on every target Rust has, so these casts lose nothing. No
        // pack reaches 2^64 bytes, and `written` is under `promised`, a `u32`.
        self.at = self
            .at
            .checked_add(header.len as u64)
            .and_then(|at| at.checked_add(stream.len() as u64))
            .ok_or(WriteError::Invariant("a pack past 2^64 bytes"))?;
        self.written = self
            .written
            .checked_add(1)
            .ok_or(WriteError::Invariant("more entries than a u64 counts"))?;

        Ok(EntryBytes { header, stream })
    }

    /// The pack's trailing checksum.
    ///
    /// # Errors
    ///
    /// [`WriteError::WrongCount`] if the entries written are not the count the header promised:
    /// the pack is not one git would read.
    pub fn finish(self) -> Result<[u8; 20], WriteError> {
        if self.written != u64::from(self.promised) {
            return Err(WriteError::WrongCount {
                promised: self.promised,
                written: self.written,
            });
        }

        Ok(self.sha.finalize().into())
    }
}

/// One entry of a pack as it is sent: the header a [`Writer`] made, then the zlib stream the
/// caller gave it, which borrows from wherever the caller keeps it (`'a`).
///
/// The two are only handed out together, in order, so that a caller cannot send one without the
/// other: the writer has hashed and counted both, and a pack missing either fails its checksum.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use = "the writer has counted this entry: the pack is broken unless both parts are sent"]
pub struct EntryBytes<'a> {
    header: Header,
    stream: &'a [u8],
}

impl EntryBytes<'_> {
    /// The bytes to send, in order: the header, then the stream.
    pub fn parts(&self) -> [&[u8]; 2] {
        [self.header.bytes(), self.stream]
    }
}

/// The most bytes an entry's header takes: a type and a size of 64 bits, 4 bits then 7 a byte,
/// in 10 bytes, then a ref-delta's base id of 20 (an ofs-delta's distance takes at most 10).
const MAX_HEADER: usize = 30;

/// An entry's header, in an array of the most it can take, and how many bytes of it are used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Header {
    bytes: [u8; MAX_HEADER],
    /// At most `MAX_HEADER`: [`Header::extend`] refuses to pass it.
    len: usize,
}

impl Header {
    /// Appends `more`, or fails if the header would pass [`MAX_HEADER`], which no entry's does.
    fn extend(&mut self, more: &[u8]) -> Result<(), WriteError> {
        let end = self
            .len
            .checked_add(more.len())
            .ok_or(WriteError::Invariant("an entry header past MAX_HEADER"))?;

        self.bytes
            .get_mut(self.len..end)
            .ok_or(WriteError::Invariant("an entry header past MAX_HEADER"))?
            .copy_from_slice(more);
        self.len = end;

        Ok(())
    }

    /// The bytes used.
    fn bytes(&self) -> &[u8] {
        #[expect(
            clippy::indexing_slicing,
            reason = "len is at most MAX_HEADER, the array's length: extend never passes it"
        )]
        let used = &self.bytes[..self.len];

        used
    }
}

/// Appends an entry's type and size to `header`: 3 bits of type, then the size 4 bits then 7 a
/// byte, lowest first.
fn size_header(header: &mut Header, number: u8, size: usize) -> Result<(), WriteError> {
    let [lowest, ..] = size.to_le_bytes();
    let mut c = (number << 4) | (lowest & 15);
    // Lossless: see `entry`.
    let mut rest = size as u64 >> 4;

    while rest != 0 {
        header.extend(&[c | 0x80])?;
        c = (rest & 0x7f) as u8;
        rest >>= 7;
    }

    header.extend(&[c])
}

/// Appends an ofs-delta's distance back to its base to `header`: 7 bits a byte, highest first,
/// each byte but the last with its high bit set, and every byte but the last one less than its
/// bits say, so no two encodings mean one distance.
fn distance(header: &mut Header, distance: u64) -> Result<(), WriteError> {
    // The bytes are found lowest first, so they are written from the end of an array of the
    // most a `u64` takes, 10, and `start` is where the first written is.
    let mut bytes = [0u8; 10];
    let mut start = bytes.len();
    let mut c = (distance & 0x7f) as u8;
    let mut rest = distance >> 7;

    loop {
        start = start
            .checked_sub(1)
            .ok_or(WriteError::Invariant("a distance past 10 bytes"))?;
        *bytes
            .get_mut(start)
            .ok_or(WriteError::Invariant("a distance past 10 bytes"))? = c;

        // Until nothing is left, each byte is one less than what is left.
        let Some(less) = rest.checked_sub(1) else {
            break;
        };

        c = 0x80 | (less & 0x7f) as u8;
        rest = less >> 7;
    }

    header.extend(
        bytes
            .get(start..)
            .ok_or(WriteError::Invariant("a distance past 10 bytes"))?,
    )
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

    const EMPTY: Header = Header {
        bytes: [0; MAX_HEADER],
        len: 0,
    };

    fn sized(number: u8, size: usize) -> Vec<u8> {
        let mut header = EMPTY;

        size_header(&mut header, number, size).unwrap();
        header.bytes().to_vec()
    }

    fn distanced(back: u64) -> Vec<u8> {
        let mut header = EMPTY;

        distance(&mut header, back).unwrap();
        header.bytes().to_vec()
    }

    #[test]
    fn writes_a_size_4_bits_then_7_a_byte() {
        assert_eq!(sized(3, 15), [0x3f]);
        assert_eq!(sized(3, 16), [0xb0, 0x01]);
        assert_eq!(sized(6, 2064), [0xe0, 0x81, 0x01]);
    }

    #[test]
    fn writes_a_distance_with_the_1_each_byte_adds() {
        assert_eq!(distanced(127), [0x7f]);
        // 128 = (0 + 1) * 128 + 0.
        assert_eq!(distanced(128), [0x80, 0x00]);
        // 16,511 = (127 + 1) * 128 + 127: the most two bytes hold.
        assert_eq!(distanced(16_511), [0xff, 0x7f]);
        // 16,512 = ((0 + 1) * 128 + 0 + 1) * 128 + 0.
        assert_eq!(distanced(16_512), [0x80, 0x80, 0x00]);
    }

    #[test]
    fn writes_the_longest_header_there_is_within_max_header() {
        // A size and a distance of 64 bits take 10 bytes each; a ref-delta's id 20.
        let mut header = EMPTY;

        size_header(&mut header, REF_DELTA, usize::MAX).unwrap();
        header.extend(&[1; 20]).unwrap();
        // On 32 bits a size takes 5 bytes.
        assert_eq!(header.len, if usize::BITS == 64 { 30 } else { 25 });
        assert_eq!(distanced(u64::MAX).len(), 10);
    }

    #[test]
    fn hands_back_the_header_it_made_and_the_callers_own_stream_uncopied() {
        let (mut writer, _) = Writer::new(1, true);
        let z = [0x78, 0x01, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01];
        let blob = Entry::Whole {
            id: ObjectId::ZERO,
            kind: ObjectType::Blob,
            size: 2,
            z: &z,
        };
        let entry = writer.entry(&blob).unwrap();
        let [header, stream] = entry.parts();

        // Type 3 and size 2 in one byte, then the stream as it was given.
        assert_eq!([header, stream], [&[0x32][..], &z]);
        assert!(std::ptr::eq(stream, &z[..]), "the stream was copied");
    }

    #[test]
    fn refuses_an_entry_past_the_count_promised_and_changes_nothing() {
        let blob = Entry::Whole {
            id: ObjectId::ZERO,
            kind: ObjectType::Blob,
            size: 0,
            z: b"",
        };
        let (mut writer, _) = Writer::new(0, true);
        let (untouched, _) = Writer::new(0, true);

        for _ in 0..10_000 {
            assert_eq!(
                writer.entry(&blob),
                Err(WriteError::TooManyEntries { promised: 0 })
            );
        }

        // Nothing was hashed, counted or kept: the pack is still the empty one promised.
        assert!(writer.offsets.is_empty());
        assert_eq!(writer.finish(), untouched.finish());
    }

    #[test]
    fn refuses_to_finish_with_another_count_than_promised() {
        let (mut writer, _) = Writer::new(2, true);
        let blob = Entry::Whole {
            id: ObjectId::ZERO,
            kind: ObjectType::Blob,
            size: 0,
            z: b"",
        };

        let _entry = writer.entry(&blob).unwrap();

        assert_eq!(
            writer.finish(),
            Err(WriteError::WrongCount {
                promised: 2,
                written: 1
            })
        );
    }
}
