//! The first pass over a pack: its header, its checksum, and where each entry is and what it
//! makes, within the limits.

use super::bases::Bases;
use super::errors::{ReadError, Refused, delta_error, zlib_error};
use super::{
    At, Budget, Checked, DISTANCE_BYTES, HEADER, Indexed, Kind, Limits, MIN_ENTRY, OFS_DELTA,
    REF_DELTA, Reader, SIZE_BYTES, TRAILER, bytes_of, number_type,
};
use crate::delta;
use crate::object::{ObjectId, ObjectType, object_digest};
use crate::zlib;
use flate2::Decompress;
use sha1::{Digest, Sha1};

impl Reader {
    /// The first pass over `pack`: its header, checksum and entries.
    pub(super) fn first_pass(
        pack: &[u8],
        limits: Limits,
        hash_blobs: bool,
    ) -> Result<Self, Refused> {
        let mut budget = Budget {
            charged: 0,
            max: limits.max_total_bytes,
        };
        // An empty pack is a push with nothing to send: no entries.
        let indexed = if pack.is_empty() {
            Ok((0, Vec::new()))
        } else {
            check_header(pack, &limits).and_then(|count| {
                index(pack, count, &limits, &mut budget, hash_blobs).map(|entries| (count, entries))
            })
        };
        let refused = |error| Refused {
            error,
            charged: budget.charged,
        };
        let (count, entries) = indexed.map_err(refused)?;
        let bases = Bases::new(&entries, limits.max_base_bytes).map_err(refused)?;

        Ok(Self {
            pack: Checked::of(pack),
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
    hash_blobs: bool,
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

    let mut decoder = Decompress::new(true);

    for _ in 0..count {
        let header = read_entry_header(body, at)?;
        let size = check_size(at, header.size)?;

        budget.charge(header.size, At::Entry(at))?;

        let stream = body.get(header.start..).ok_or(ReadError::Invariant(
            "an entry's stream starting past the pack",
        ))?;
        let mut delta_sizes = [0; delta::SIZES_BYTES];
        let mut kind = header.kind;
        let used = match header.kind {
            Kind::Whole(ObjectType::Blob, _) if hash_blobs => {
                let mut sha = object_digest(ObjectType::Blob, size);
                let used = zlib::measure_chunks(&mut decoder, stream, size, |data| {
                    sha.update(data);
                    Ok(())
                });

                kind = Kind::Whole(ObjectType::Blob, Some(ObjectId(sha.finalize().into())));
                used
            }
            Kind::Whole(..) => zlib::measure_chunks(&mut decoder, stream, size, |_| Ok(())),
            // A delta's two size varints take at most 20 bytes.
            Kind::OfsDelta(_) | Kind::RefDelta(_) => {
                zlib::measure_head(&mut decoder, stream, size, &mut delta_sizes)
            }
        }
        .map_err(|error| zlib_error(at, error))?;

        if matches!(header.kind, Kind::OfsDelta(_) | Kind::RefDelta(_)) {
            let sizes = delta_sizes
                .get(..size.min(delta_sizes.len()))
                .ok_or(ReadError::Invariant("the delta sizes past the prefix"))?;
            let result = delta::result_size(sizes).map_err(|error| delta_error(at, error))?;

            check_size(at, result)?;
            budget.charge(result, At::Entry(at))?;
        }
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
            kind,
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

/// In each byte of an entry's header: more bytes follow.
const MORE: u8 = 0x80;

/// The bits of a number in each byte after an entry's first.
const SEVEN_BITS: u8 = 0x7f;

/// The first byte of an entry: its type in the three bits above its size's low four.
const TYPE_SHIFT: u32 = 4;
const TYPE_BITS: u8 = 0b111;
const FIRST_SIZE_BITS: u8 = 0b1111;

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
    let number = (c >> TYPE_SHIFT) & TYPE_BITS;
    let mut size = u64::from(c & FIRST_SIZE_BITS);
    // 4 bits from the first byte, then 7 from each byte after it: where each byte's bits go,
    // for as many bytes as a size may take.
    let mut shifts = (TYPE_SHIFT..TYPE_SHIFT + 7 * (SIZE_BYTES - 1)).step_by(7);

    while c & MORE != 0 {
        let shift = shifts.next().ok_or(ReadError::NumberTooLong { offset })?;

        c = bytes.byte()?;
        size |= u64::from(c & SEVEN_BITS) << shift;
    }

    let kind = match number {
        OFS_DELTA => {
            let mut c = bytes.byte()?;
            let mut distance = u64::from(c & SEVEN_BITS);
            // The bytes after the first a distance may take.
            let mut more = 1..DISTANCE_BYTES;

            // Each byte after the first adds 1 first, so that no two encodings mean one
            // distance. 8 bytes make under 2^57, so neither the sum nor the shift overflows.
            while c & MORE != 0 {
                more.next().ok_or(ReadError::NumberTooLong { offset })?;
                c = bytes.byte()?;

                let plus_one = distance
                    .checked_add(1)
                    .ok_or(ReadError::Invariant("a distance of 8 bytes past 64 bits"))?;

                distance = (plus_one << 7) | u64::from(c & SEVEN_BITS);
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
        _ => Kind::Whole(
            number_type(number).ok_or(ReadError::BadType { number, offset })?,
            None,
        ),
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
    fn take_id(&mut self) -> Result<[u8; ObjectId::LEN], ReadError> {
        let (&id, rest) = self.rest.split_first_chunk().ok_or(ReadError::Truncated {
            offset: self.offset,
        })?;

        self.rest = rest;

        Ok(id)
    }
}
