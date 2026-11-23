use super::errors::ReadError;
use super::{HEADER, OFS_DELTA, REF_DELTA, number_type};
use crate::object::{ObjectId, ObjectType};

pub(super) const SIZE_BYTES: u32 = 9;

pub(super) const DISTANCE_BYTES: u32 = 8;

pub(super) const LONGEST: usize = 29;

const MORE: u8 = 0x80;

const SEVEN_BITS: u8 = 0x7f;

const TYPE_SHIFT: u32 = 4;
const TYPE_BITS: u8 = 0b111;
const FIRST_SIZE_BITS: u8 = 0b1111;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Form {
    Whole(ObjectType),
    Ofs(usize),
    Ref(ObjectId),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Head {
    pub(super) form: Form,
    pub(super) size: u64,
    pub(super) len: usize,
}

pub(super) fn parse(head: &[u8], at: usize) -> Result<Option<Head>, ReadError> {
    match read(head, at) {
        Ok(head) => Ok(Some(head)),
        Err(Cut) => Ok(None),
        Err(Refused(error)) => Err(error),
    }
}

enum Stop {
    Cut,
    Refused(ReadError),
}

use Stop::{Cut, Refused};

impl From<ReadError> for Stop {
    fn from(error: ReadError) -> Self {
        Refused(error)
    }
}

fn read(head: &[u8], at: usize) -> Result<Head, Stop> {
    let mut bytes = head.iter().copied();
    let mut next = || bytes.next().ok_or(Cut);
    let mut c = next()?;
    let number = (c >> TYPE_SHIFT) & TYPE_BITS;
    let mut size = u64::from(c & FIRST_SIZE_BITS);
    let mut shifts = (TYPE_SHIFT..TYPE_SHIFT + 7 * (SIZE_BYTES - 1)).step_by(7);
    let mut len = 1usize;

    while c & MORE != 0 {
        let shift = shifts
            .next()
            .ok_or(ReadError::NumberTooLong { offset: at })?;

        c = next()?;
        len = more(len)?;
        size |= u64::from(c & SEVEN_BITS) << shift;
    }

    let form = match number {
        OFS_DELTA => {
            let mut c = next()?;
            let mut distance = u64::from(c & SEVEN_BITS);
            let mut left = 1..DISTANCE_BYTES;

            len = more(len)?;

            while c & MORE != 0 {
                left.next().ok_or(ReadError::NumberTooLong { offset: at })?;
                c = next()?;
                len = more(len)?;

                let plus_one = distance
                    .checked_add(1)
                    .ok_or(ReadError::Invariant("a distance of 8 bytes past 64 bits"))?;

                distance = (plus_one << 7) | u64::from(c & SEVEN_BITS);
            }

            if distance == 0 {
                return Err(ReadError::DeltaOnItself { offset: at }.into());
            }

            let base = usize::try_from(distance)
                .ok()
                .and_then(|distance| at.checked_sub(distance))
                .filter(|&base| base >= HEADER)
                .ok_or(ReadError::BaseBeforePack { offset: at })?;

            Form::Ofs(base)
        }
        REF_DELTA => {
            let mut id = [0; ObjectId::LEN];

            for byte in &mut id {
                *byte = next()?;
            }

            len = len.checked_add(ObjectId::LEN).ok_or(ReadError::Invariant(
                "an entry header past the address space",
            ))?;

            Form::Ref(ObjectId(id))
        }
        _ => Form::Whole(number_type(number).ok_or(ReadError::BadType { number, offset: at })?),
    };

    Ok(Head { form, size, len })
}

fn more(len: usize) -> Result<usize, ReadError> {
    len.checked_add(1).ok_or(ReadError::Invariant(
        "an entry header past the address space",
    ))
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_possible_truncation,
        clippy::disallowed_macros,
        clippy::disallowed_methods,
        clippy::indexing_slicing
    )]

    use super::*;

    #[test]
    fn says_a_header_cut_anywhere_needs_more_bytes_and_reads_it_whole_once_they_are_there() {
        let id = ObjectId([7; ObjectId::LEN]);
        let whole = [0b1011_0101, 0x7f];
        let ofs = [0b0110_0001, 0x81, 0x00];
        let reference = [&[0b0111_0010][..], &id.0].concat();

        for (head, at, want) in [
            (
                &whole[..],
                12,
                Head {
                    form: Form::Whole(ObjectType::Blob),
                    size: 5 | (0x7f << 4),
                    len: 2,
                },
            ),
            (
                &ofs[..],
                300,
                Head {
                    form: Form::Ofs(300 - 256),
                    size: 1,
                    len: 3,
                },
            ),
            (
                &reference[..],
                12,
                Head {
                    form: Form::Ref(id),
                    size: 2,
                    len: 21,
                },
            ),
        ] {
            for cut in 0..head.len() {
                assert_eq!(parse(&head[..cut], at), Ok(None), "cut at {cut}");
            }

            assert_eq!(parse(head, at), Ok(Some(want)));
        }
    }

    #[test]
    fn refuses_a_size_over_nine_bytes_a_distance_over_eight_and_a_base_before_the_pack() {
        assert_eq!(
            parse(
                &[0xb0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00],
                12
            ),
            Err(ReadError::NumberTooLong { offset: 12 })
        );
        assert_eq!(
            parse(&[0x60, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80], 12),
            Err(ReadError::NumberTooLong { offset: 12 })
        );
        assert_eq!(
            parse(&[0x60, 0x05], 16),
            Err(ReadError::BaseBeforePack { offset: 16 })
        );
        assert_eq!(
            parse(&[0x60, 0x00], 16),
            Err(ReadError::DeltaOnItself { offset: 16 })
        );
        assert_eq!(
            parse(&[0x50], 12),
            Err(ReadError::BadType {
                number: 5,
                offset: 12
            })
        );
    }

    #[test]
    fn no_header_is_longer_than_the_room_kept_for_one() {
        let ref_delta_of_the_longest_size = [&[0xff; 8][..], &[0x7f], &[0; 20]].concat();

        assert_eq!(
            parse(&ref_delta_of_the_longest_size, 12).map(|h| h.map(|h| h.len)),
            Ok(Some(LONGEST))
        );
    }
}
