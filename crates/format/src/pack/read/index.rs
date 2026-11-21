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
    pub(super) fn first_pass(
        pack: &[u8],
        limits: Limits,
        hash_blobs: bool,
    ) -> Result<Self, Refused> {
        let mut budget = Budget {
            charged: 0,
            max: limits.max_total_bytes,
        };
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

fn check_header(pack: &[u8], limits: &Limits) -> Result<u32, ReadError> {
    let [b'P', b'A', b'C', b'K', v0, v1, v2, v3, c0, c1, c2, c3, ..] = *pack else {
        return Err(ReadError::NotAPack);
    };

    if pack.len() < HEADER + TRAILER {
        return Err(ReadError::NotAPack);
    }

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

fn index(
    pack: &[u8],
    count: u32,
    limits: &Limits,
    budget: &mut Budget,
    hash_blobs: bool,
) -> Result<Vec<Indexed>, ReadError> {
    let (body, _) = pack
        .split_last_chunk::<TRAILER>()
        .ok_or(ReadError::Invariant("a pack shorter than its checksum"))?;
    let mut entries = Vec::new();
    let most_the_pack_can_hold = usize::try_from(count)
        .unwrap_or(usize::MAX)
        .min(body.len() / MIN_ENTRY);
    let mut at = HEADER;

    entries
        .try_reserve_exact(most_the_pack_can_hold)
        .map_err(|_| ReadError::OutOfMemory {
            size: bytes_of::<Indexed>(most_the_pack_can_hold),
            at: None,
        })?;

    let mut decoder = Decompress::new(true);

    for _ in 0..count {
        let entry = measure_entry(body, at, limits, budget, hash_blobs, &mut decoder)?;

        entries.try_reserve(1).map_err(|_| ReadError::OutOfMemory {
            size: entries
                .len()
                .checked_add(1)
                .map_or(usize::MAX, bytes_of::<Indexed>),
            at: Some(At::Entry(at)),
        })?;
        entries.push(entry);
        at = entry.end;
    }

    if at != body.len() {
        return Err(ReadError::Junk { offset: at });
    }

    Ok(entries)
}

fn measure_entry(
    body: &[u8],
    at: usize,
    limits: &Limits,
    budget: &mut Budget,
    hash_blobs: bool,
    decoder: &mut Decompress,
) -> Result<Indexed, ReadError> {
    let header = read_entry_header(body, at)?;
    let size = within_object_limit(limits, at, header.size)?;

    budget.charge(header.size, At::Entry(at))?;

    let stream = body.get(header.start..).ok_or(ReadError::Invariant(
        "an entry's stream starting past the pack",
    ))?;
    let mut delta_sizes = [0; delta::SIZES_BYTES];
    let mut kind = header.kind;
    let used = match header.kind {
        Kind::Whole(ObjectType::Blob, _) if hash_blobs => {
            let mut sha = object_digest(ObjectType::Blob, size);
            let used = zlib::measure_chunks(decoder, stream, size, |data| {
                sha.update(data);
                Ok(())
            });

            kind = Kind::Whole(ObjectType::Blob, Some(ObjectId(sha.finalize().into())));
            used
        }
        Kind::Whole(..) => zlib::measure_chunks(decoder, stream, size, |_| Ok(())),
        Kind::OfsDelta(_) | Kind::RefDelta(_) => {
            zlib::measure_head(decoder, stream, size, &mut delta_sizes)
        }
    }
    .map_err(|error| zlib_error(at, error))?;

    if matches!(header.kind, Kind::OfsDelta(_) | Kind::RefDelta(_)) {
        let sizes = delta_sizes
            .get(..size.min(delta_sizes.len()))
            .ok_or(ReadError::Invariant("the delta sizes past the prefix"))?;
        let result = delta::result_size(sizes).map_err(|error| delta_error(at, error))?;

        within_object_limit(limits, at, result)?;
        budget.charge(result, At::Entry(at))?;
    }

    let end = header
        .start
        .checked_add(used)
        .ok_or(ReadError::Invariant("an entry ending past the pack"))?;

    Ok(Indexed {
        offset: at,
        kind,
        size,
        start: header.start,
        end,
    })
}

fn within_object_limit(limits: &Limits, offset: usize, size: u64) -> Result<usize, ReadError> {
    usize::try_from(size)
        .ok()
        .filter(|&size| size <= limits.max_object_bytes)
        .ok_or(ReadError::ObjectTooLarge {
            offset,
            size,
            max: limits.max_object_bytes,
        })
}

const MORE: u8 = 0x80;

const SEVEN_BITS: u8 = 0x7f;

const TYPE_SHIFT: u32 = 4;
const TYPE_BITS: u8 = 0b111;
const FIRST_SIZE_BITS: u8 = 0b1111;

struct EntryHeader {
    kind: Kind,
    size: u64,
    start: usize,
}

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
            let mut more = 1..DISTANCE_BYTES;

            while c & MORE != 0 {
                more.next().ok_or(ReadError::NumberTooLong { offset })?;
                c = bytes.byte()?;

                let plus_one = distance
                    .checked_add(1)
                    .ok_or(ReadError::Invariant("a distance of 8 bytes past 64 bits"))?;

                distance = (plus_one << 7) | u64::from(c & SEVEN_BITS);
            }

            if distance == 0 {
                return Err(ReadError::DeltaOnItself { offset });
            }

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

    fn take_id(&mut self) -> Result<[u8; ObjectId::LEN], ReadError> {
        let (&id, rest) = self.rest.split_first_chunk().ok_or(ReadError::Truncated {
            offset: self.offset,
        })?;

        self.rest = rest;

        Ok(id)
    }
}
