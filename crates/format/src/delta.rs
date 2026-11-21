use std::fmt;

const SIZE_BITS: u32 = u64::BITS;

const SIZE_BYTES: u32 = SIZE_BITS.div_ceil(7);

pub(crate) const SIZES_BYTES: usize = 20;

const HIGH_BIT: u8 = 0x80;

const LOW_SEVEN_BITS: u8 = 0x7f;

const COPY_OFFSET_BYTES: usize = 4;
const COPY_LENGTH_BYTES: usize = 3;
const COPY_LENGTH_SHIFT: u8 = 4;

const PRESENT_BYTES: [(u8, u32); 4] = [(1, 0), (2, 8), (4, 16), (8, 24)];

const MIN_DELTA: usize = 4;

const COPY_SIZE_OF_ZERO: u64 = 0x10000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeltaError {
    TooShort { len: usize },
    Truncated,
    SizeTooLong,
    PaddedSize,
    WrongBase { declared: u64, actual: usize },
    TooLarge { declared: u64, max: usize },
    CopyOutOfRange,
    ReservedOp,
    WrongSize,
    OutOfMemory { size: usize },
}

impl DeltaError {
    pub fn code(&self) -> &'static str {
        match *self {
            Self::TooShort { .. } => "delta.too_short",
            Self::Truncated => "delta.truncated",
            Self::SizeTooLong => "delta.size_too_long",
            Self::PaddedSize => "delta.padded_size",
            Self::WrongBase { .. } => "delta.wrong_base",
            Self::TooLarge { .. } => "delta.too_large",
            Self::CopyOutOfRange => "delta.copy_out_of_range",
            Self::ReservedOp => "delta.reserved_op",
            Self::WrongSize => "delta.wrong_size",
            Self::OutOfMemory { .. } => "delta.out_of_memory",
        }
    }
}

impl fmt::Display for DeltaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::TooShort { len } => {
                write!(f, "delta of {len} bytes, under the {MIN_DELTA} git reads")
            }
            Self::Truncated => write!(f, "delta ends inside a size or an instruction"),
            Self::SizeTooLong => write!(f, "delta size over {SIZE_BITS} bits"),
            Self::PaddedSize => write!(f, "delta size over {SIZE_BYTES} bytes"),
            Self::WrongBase { declared, actual } => {
                write!(
                    f,
                    "delta is for a base of {declared} bytes, this one has {actual}"
                )
            }
            Self::TooLarge { declared, max } => {
                write!(f, "delta makes {declared} bytes, over the {max} allowed")
            }
            Self::CopyOutOfRange => write!(f, "delta copy out of range"),
            Self::ReservedOp => write!(f, "bad delta instruction 0"),
            Self::WrongSize => write!(f, "delta result size mismatch"),
            Self::OutOfMemory { size } => write!(f, "no memory for a delta result of {size} bytes"),
        }
    }
}

impl std::error::Error for DeltaError {}

impl crate::CodedError for DeltaError {
    fn code(&self) -> &'static str {
        DeltaError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::TooShort { .. }
            | Self::Truncated
            | Self::SizeTooLong
            | Self::PaddedSize
            | Self::WrongBase { .. }
            | Self::CopyOutOfRange
            | Self::ReservedOp
            | Self::WrongSize => crate::Blame::Input,
            Self::TooLarge { .. } => crate::Blame::Limit,
            Self::OutOfMemory { .. } => crate::Blame::Host,
        }
    }
}

struct Reader<'a> {
    rest: &'a [u8],
}

impl<'a> Reader<'a> {
    fn byte(&mut self) -> Result<u8, DeltaError> {
        let (&first, rest) = self.rest.split_first().ok_or(DeltaError::Truncated)?;

        self.rest = rest;

        Ok(first)
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], DeltaError> {
        if n > self.rest.len() {
            return Err(DeltaError::Truncated);
        }

        let (head, rest) = self.rest.split_at(n);

        self.rest = rest;

        Ok(head)
    }

    fn varint(&mut self) -> Result<u64, DeltaError> {
        let mut value = 0u64;

        for shift in (0..SIZE_BITS).step_by(7) {
            let byte = self.byte()?;
            let bits = u64::from(byte & LOW_SEVEN_BITS);
            let moved = bits << shift;

            if moved >> shift != bits {
                return Err(DeltaError::SizeTooLong);
            }

            value |= moved;

            if byte & HIGH_BIT == 0 {
                return Ok(value);
            }
        }

        Err(DeltaError::PaddedSize)
    }

    fn sparse(&mut self, mask: u8, count: usize) -> Result<u64, DeltaError> {
        let mut value = 0u64;

        for (bit, shift) in PRESENT_BYTES.into_iter().take(count) {
            if mask & bit != 0 {
                value |= u64::from(self.byte()?) << shift;
            }
        }

        Ok(value)
    }
}

pub(crate) fn result_size(delta: &[u8]) -> Result<u64, DeltaError> {
    let mut delta = Reader { rest: delta };

    delta.varint()?;
    delta.varint()
}

pub fn apply(base: &[u8], delta: &[u8], max_result: usize) -> Result<Vec<u8>, DeltaError> {
    if delta.len() < MIN_DELTA {
        return Err(DeltaError::TooShort { len: delta.len() });
    }

    let mut delta = Reader { rest: delta };
    let declared = delta.varint()?;

    if declared != base.len() as u64 {
        return Err(DeltaError::WrongBase {
            declared,
            actual: base.len(),
        });
    }

    let declared = delta.varint()?;
    let size = usize::try_from(declared)
        .ok()
        .filter(|&size| size <= max_result)
        .ok_or(DeltaError::TooLarge {
            declared,
            max: max_result,
        })?;
    let mut out = Vec::new();

    out.try_reserve_exact(size)
        .map_err(|_| DeltaError::OutOfMemory { size })?;

    while !delta.rest.is_empty() {
        let op = delta.byte()?;
        let piece = if op & HIGH_BIT != 0 {
            let offset = delta.sparse(op, COPY_OFFSET_BYTES)?;
            let length = match delta.sparse(op >> COPY_LENGTH_SHIFT, COPY_LENGTH_BYTES)? {
                0 => COPY_SIZE_OF_ZERO,
                n => n,
            };
            let start = usize::try_from(offset).ok();
            let end = offset
                .checked_add(length)
                .and_then(|end| usize::try_from(end).ok());

            start
                .zip(end)
                .and_then(|(start, end)| base.get(start..end))
                .ok_or(DeltaError::CopyOutOfRange)?
        } else if op != 0 {
            delta.take(usize::from(op))?
        } else {
            return Err(DeltaError::ReservedOp);
        };

        if out
            .len()
            .checked_add(piece.len())
            .is_none_or(|made| made > size)
        {
            return Err(DeltaError::WrongSize);
        }

        out.extend_from_slice(piece);
    }

    if out.len() != size {
        return Err(DeltaError::WrongSize);
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::cast_possible_truncation,
        clippy::disallowed_macros,
        clippy::disallowed_methods
    )]

    use super::*;

    #[test]
    fn a_deltas_two_sizes_fit_in_sizes_bytes() {
        assert_eq!(SIZES_BYTES, 2 * SIZE_BYTES as usize);
    }

    const BASE: &[u8] = b"hello, world";
    const NO_LIMIT: usize = usize::MAX;

    fn on_base(delta: &[u8]) -> Result<Vec<u8>, DeltaError> {
        apply(BASE, delta, NO_LIMIT)
    }

    #[test]
    fn copies_from_the_base_and_inserts_new_bytes() {
        let delta = [&[12, 12, 0x90, 7, 5][..], b"there"].concat();

        assert_eq!(on_base(&delta).unwrap(), b"hello, there");
    }

    #[test]
    fn reads_an_offset_and_a_size_of_several_bytes() {
        let base: Vec<u8> = (0..70_000u32).map(|i| (i % 251) as u8).collect();
        let delta = [0xf0, 0xa2, 0x04, 0xac, 0x02, 0xb3, 0x02, 0x01, 0x2c, 0x01];

        assert_eq!(apply(&base, &delta, NO_LIMIT).unwrap(), &base[258..558]);
    }

    #[test]
    fn a_copy_size_of_zero_means_65536() {
        let base = vec![7u8; 0x10000];
        let delta = [0x80, 0x80, 0x04, 0x80, 0x80, 0x04, 0x80];

        assert_eq!(apply(&base, &delta, NO_LIMIT).unwrap(), base);
    }

    #[test]
    fn makes_an_empty_result() {
        assert_eq!(apply(b"", &[0x80, 0, 0x80, 0], NO_LIMIT).unwrap(), b"");
    }

    #[test]
    fn refuses_a_delta_of_fewer_than_4_bytes_as_git_does() {
        assert_eq!(
            apply(b"", &[0, 0], NO_LIMIT),
            Err(DeltaError::TooShort { len: 2 })
        );
        assert_eq!(on_base(&[12, 0, 0]), Err(DeltaError::TooShort { len: 3 }));
        assert_eq!(on_base(&[]), Err(DeltaError::TooShort { len: 0 }));
    }

    #[test]
    fn refuses_a_delta_for_another_base() {
        assert_eq!(
            on_base(&[5, 1, 1, b'A']),
            Err(DeltaError::WrongBase {
                declared: 5,
                actual: 12
            })
        );
    }

    #[test]
    fn refuses_a_copy_past_the_end_of_the_base() {
        assert_eq!(
            on_base(&[12, 20, 0x90, 20]),
            Err(DeltaError::CopyOutOfRange)
        );
        assert_eq!(
            on_base(&[12, 1, 0x91, 12, 1]),
            Err(DeltaError::CopyOutOfRange)
        );
    }

    #[test]
    fn refuses_the_reserved_instruction() {
        assert_eq!(on_base(&[12, 1, 0, 0]), Err(DeltaError::ReservedOp));
    }

    #[test]
    fn refuses_a_result_of_another_size_than_declared() {
        assert_eq!(
            on_base(&[12, 5, 0x90, 2]),
            Err(DeltaError::WrongSize),
            "fewer bytes"
        );
        assert_eq!(
            on_base(&[12, 1, 0x90, 2]),
            Err(DeltaError::WrongSize),
            "more bytes, by a copy"
        );
        assert_eq!(
            on_base(&[12, 1, 2, b'a', b'b']),
            Err(DeltaError::WrongSize),
            "more bytes, by an insert"
        );
    }

    #[test]
    fn refuses_a_delta_that_ends_early() {
        assert_eq!(
            on_base(&[0x8c, 0x80, 0x80, 0x80]),
            Err(DeltaError::Truncated),
            "inside the base's size"
        );
        assert_eq!(
            on_base(&[12, 0x80, 0x80, 0x80]),
            Err(DeltaError::Truncated),
            "inside the result's size"
        );
        assert_eq!(
            on_base(&[12, 7, 0x91, 0]),
            Err(DeltaError::Truncated),
            "a copy without its size byte"
        );
        assert_eq!(
            on_base(&[12, 3, 3, b'a']),
            Err(DeltaError::Truncated),
            "an insert of 3 with 1 left"
        );
    }

    #[test]
    fn reads_a_size_padded_with_bytes_that_add_nothing_and_refuses_a_bit_past_the_64th() {
        let padded = [&[0x8c][..], &[0x80; 8], &[0, 0x80], &[0x80; 8], &[0]].concat();

        assert_eq!(on_base(&padded).unwrap(), b"");
        assert_eq!(
            on_base(&[&[0x8c][..], &[0x80; 8], &[0x01, 0]].concat()),
            Err(DeltaError::WrongBase {
                declared: (1 << 63) + 12,
                actual: 12
            })
        );
        assert_eq!(
            on_base(&[&[0x8c][..], &[0x80; 8], &[0x02, 0]].concat()),
            Err(DeltaError::SizeTooLong)
        );
    }

    #[test]
    fn refuses_a_size_of_more_than_10_bytes_which_git_cannot_read_back() {
        let eleven = [&[0x8c][..], &[0x80; 9], &[0]].concat();
        let cases = [
            [&eleven[..], &[0]].concat(),
            [&[12][..], &eleven].concat(),
            [&[0x8c][..], &[0x80; 18], &[0, 0]].concat(),
            [&[0x8c][..], &[0x80; 9], &[0x01, 0]].concat(),
        ];

        for delta in cases {
            assert_eq!(on_base(&delta), Err(DeltaError::PaddedSize), "{delta:x?}");
            assert_eq!(
                result_size(&delta),
                Err(DeltaError::PaddedSize),
                "{delta:x?}"
            );
        }
    }

    #[test]
    fn refuses_a_result_over_the_limit_before_allocating() {
        let delta = [12, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01];

        assert_eq!(
            apply(BASE, &delta, 1 << 20),
            Err(DeltaError::TooLarge {
                declared: 1 << 49,
                max: 1 << 20
            })
        );
        assert_eq!(
            apply(BASE, &[12, 12, 0x90, 12], 11),
            Err(DeltaError::TooLarge {
                declared: 12,
                max: 11
            })
        );
        assert_eq!(apply(BASE, &[12, 12, 0x90, 12], 12).unwrap(), BASE);
    }

    #[cfg(target_pointer_width = "64")]
    #[test]
    fn refuses_a_result_no_allocator_can_hold_with_an_error_not_an_abort() {
        let delta = [12, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x40];

        assert_eq!(
            on_base(&delta),
            Err(DeltaError::OutOfMemory { size: 1 << 55 })
        );
    }
}
