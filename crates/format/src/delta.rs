//! Git's deltas: a result made of copies from a base object and inserted bytes.
//!
//! A delta is two sizes and then instructions:
//!
//! ```text
//! <size of the base> <size of the result> <instruction>...
//! ```
//!
//! Each size is a varint: 7 bits a byte, lowest bits first, the high bit set on every byte but
//! the last. An instruction is one byte, and its high bit says which kind it is:
//!
//! ```text
//! 1sssoooo  copy: each set `o` bit means one byte of the offset follows, each set `s` bit
//!           one byte of the size, lowest byte first. A size of 0 means 65,536.
//! 0nnnnnnn  insert: the next `n` bytes of the delta itself, 1 to 127 of them.
//! 00000000  reserved: git refuses it, and so does this.
//! ```
//!
//! git refuses a delta of fewer than 4 bytes whatever it says, and so does this.
//!
//! Here this is stricter than `git index-pack`: it refuses a size of more than ten bytes, the
//! most a 64-bit number needs. index-pack takes a size padded with any number of bytes that add
//! nothing, but git reads an object's size back (`git cat-file -s`, and before streaming a blob)
//! from only the first 20 bytes of its delta (`get_size_from_delta` in packfile.c). grove sends
//! on a delta as it arrived, so a client's git would misread an object grove served. Two sizes of
//! at most ten bytes each end within the 20, where git reads them rightly.
//!
//! The limit is conservative. No git writes a padded size, and git reads some longer encodings
//! rightly, by the look of it every time (sizes of 11 and 1 bytes, 1 and 11, 19 and 1), since the
//! bytes it cuts off add nothing. What is known to break is narrower: a result's size that
//! crosses byte 20 (git keeps the bits before it, and reads 300 as 44), and a base's size of 20
//! bytes or more (git reads past its buffer, a different size on each run).
//!
//! The delta comes from whoever pushed, so every byte of it is checked: nothing here trusts a
//! size, an offset or a length it has read.

use std::fmt;

/// The bits of a size: a `u64`, as git's `size_t` on 64 bits.
const SIZE_BITS: u32 = u64::BITS;

/// The most bytes a size may take: 7 bits a byte, so ten hold 64 bits. Two such sizes take at
/// most the 20 bytes git reads them back from (`delta_head` in `get_size_from_delta`).
const SIZE_BYTES: u32 = SIZE_BITS.div_ceil(7);

/// The most bytes a delta's two sizes take, at its start.
pub(crate) const SIZES_BYTES: usize = 20;

/// In a size's byte: more bytes follow. In an instruction: it is a copy.
const HIGH_BIT: u8 = 0x80;

/// A size's seven bits in each byte.
const LOW_SEVEN_BITS: u8 = 0x7f;

/// The bytes a copy's offset and length may take, each present where its bit of the
/// instruction is set: the offset's four in its low bits, the length's three above them.
const COPY_OFFSET_BYTES: usize = 4;
const COPY_LENGTH_BYTES: usize = 3;
const COPY_LENGTH_SHIFT: u8 = 4;

/// Each bit of an instruction that says a byte of a copy's number follows, and where that
/// byte goes in the number.
const PRESENT_BYTES: [(u8, u32); 4] = [(1, 0), (2, 8), (4, 16), (8, 24)];

/// The fewest bytes a delta may be: git's `DELTA_SIZE_MIN`, below which its `patch_delta`
/// refuses a delta whatever it says (`git index-pack` reports "failed to apply delta").
const MIN_DELTA: usize = 4;

/// What a copy's size of 0 stands for.
const COPY_SIZE_OF_ZERO: u64 = 0x10000;

/// Why a delta was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeltaError {
    /// The delta is `len` bytes, under the 4 git requires of any delta.
    TooShort { len: usize },
    /// The delta ends inside a size or an instruction.
    Truncated,
    /// A size has a bit set past the 64th, in its tenth byte, which git refuses.
    SizeTooLong,
    /// A size takes more than ten bytes: git's index-pack takes it, but git cannot read the
    /// object's size back rightly when the two sizes end past the delta's first 20 bytes.
    PaddedSize,
    /// The delta was made for a base of another size.
    WrongBase { declared: u64, actual: usize },
    /// The result would be larger than the caller allows.
    TooLarge { declared: u64, max: usize },
    /// A copy reaches past the end of the base.
    CopyOutOfRange,
    /// The reserved instruction 0.
    ReservedOp,
    /// The instructions make more or fewer bytes than the delta declared.
    WrongSize,
    /// No memory could be had for a result of `size` bytes.
    OutOfMemory { size: usize },
}

impl DeltaError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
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

// A delta wraps no other error. Its one limit is the caller's largest result.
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

/// The part of a delta not read yet. Reading moves its start forward; nothing is copied. It
/// borrows from the delta (`'a`).
struct Reader<'a> {
    rest: &'a [u8],
}

impl<'a> Reader<'a> {
    fn byte(&mut self) -> Result<u8, DeltaError> {
        let (&first, rest) = self.rest.split_first().ok_or(DeltaError::Truncated)?;

        self.rest = rest;

        Ok(first)
    }

    /// The next `n` bytes. They borrow from the delta (`'a`), not from this reader, so the
    /// caller can keep them while it reads on.
    fn take(&mut self, n: usize) -> Result<&'a [u8], DeltaError> {
        if n > self.rest.len() {
            return Err(DeltaError::Truncated);
        }

        let (head, rest) = self.rest.split_at(n);

        self.rest = rest;

        Ok(head)
    }

    /// A size, 7 bits a byte, lowest first, as git's `get_delta_hdr_size` reads it, in at most
    /// ten bytes ([`DeltaError::PaddedSize`] past them; the module's doc says why). Of a set bit
    /// past the 64th, which only the tenth byte can hold, git refuses one ("size_t overflow"),
    /// so the bound matches what git's own delta reader can serve.
    fn varint(&mut self) -> Result<u64, DeltaError> {
        let mut value = 0u64;

        // Where each byte's bits land: byte i at bit 7i, for the ten bytes a size may take.
        for shift in (0..SIZE_BITS).step_by(7) {
            let byte = self.byte()?;
            let bits = u64::from(byte & LOW_SEVEN_BITS);
            let moved = bits << shift;

            // Bits shifted past the 64th would be lost.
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

    /// A copy's offset or size: for each of the `count` bits of `mask` that is set, from the
    /// lowest, one byte follows, and it is that byte of the number.
    fn sparse(&mut self, mask: u8, count: usize) -> Result<u64, DeltaError> {
        let mut value = 0u64;

        // Each bit of the mask, and where its byte goes in the number.
        for (bit, shift) in PRESENT_BYTES.into_iter().take(count) {
            if mask & bit != 0 {
                value |= u64::from(self.byte()?) << shift;
            }
        }

        Ok(value)
    }
}

/// The size of the object `delta` makes, read from its header alone. A pack's first pass uses
/// it to check a delta's result against the limits before any base is at hand.
pub(crate) fn result_size(delta: &[u8]) -> Result<u64, DeltaError> {
    let mut delta = Reader { rest: delta };

    delta.varint()?;
    delta.varint()
}

/// Builds the object `delta` describes from `base`.
///
/// `max_result` is the largest result the caller accepts. It is checked before anything is
/// allocated, because the size is the pusher's claim: without the bound, 9 bytes of delta could
/// ask for 64 petabytes.
///
/// ```
/// use grove_format::delta::apply;
///
/// // From a base of 5 bytes, a result of 12: copy 5 bytes from offset 0, then insert 7.
/// let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
///
/// assert_eq!(apply(b"hello", &delta, 1 << 20)?, b"hello, world");
/// # Ok::<(), grove_format::delta::DeltaError>(())
/// ```
///
/// # Errors
///
/// A [`DeltaError`] saying what is wrong with the delta, the base or the size. Nothing here
/// panics on any input.
pub fn apply(base: &[u8], delta: &[u8], max_result: usize) -> Result<Vec<u8>, DeltaError> {
    if delta.len() < MIN_DELTA {
        return Err(DeltaError::TooShort { len: delta.len() });
    }

    let mut delta = Reader { rest: delta };
    let declared = delta.varint()?;

    // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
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

    // The limit may be as large as the address space: an allocation that fails is an error,
    // not an abort.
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
            // `None` for a number past the address space or a range past the base's end.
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

        // More than is left to make; a sum past the address space is more than any size.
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
    // Tests may add, cast, assert, print and copy; clippy.toml allows them the rest.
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

    /// `apply` on `BASE`.
    fn on_base(delta: &[u8]) -> Result<Vec<u8>, DeltaError> {
        apply(BASE, delta, NO_LIMIT)
    }

    #[test]
    fn copies_from_the_base_and_inserts_new_bytes() {
        // Base of 12 bytes, result of 12. 0x90: a copy with one size byte and no offset byte,
        // so 7 bytes from offset 0. Then an insert of 5.
        let delta = [&[12, 12, 0x90, 7, 5][..], b"there"].concat();

        assert_eq!(on_base(&delta).unwrap(), b"hello, there");
    }

    #[test]
    fn reads_an_offset_and_a_size_of_several_bytes() {
        let base: Vec<u8> = (0..70_000u32).map(|i| (i % 251) as u8).collect();
        // Base size 70,000 and result size 300 as varints. 0xb3: offset bytes 0 and 1, size
        // bytes 0 and 1. Offset 0x0102 = 258, size 0x012c = 300.
        let delta = [0xf0, 0xa2, 0x04, 0xac, 0x02, 0xb3, 0x02, 0x01, 0x2c, 0x01];

        assert_eq!(apply(&base, &delta, NO_LIMIT).unwrap(), &base[258..558]);
    }

    #[test]
    fn a_copy_size_of_zero_means_65536() {
        let base = vec![7u8; 0x10000];
        // Both sizes are 65,536. 0x80: a copy with no offset byte and no size byte.
        let delta = [0x80, 0x80, 0x04, 0x80, 0x80, 0x04, 0x80];

        assert_eq!(apply(&base, &delta, NO_LIMIT).unwrap(), base);
    }

    #[test]
    fn makes_an_empty_result() {
        // Sizes padded to the 4 bytes git requires of a delta: each says 0 in two bytes.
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
        // Offset 12 is the end of the base: a copy of 1 byte from there is out of range.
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
        // Each at least the 4 bytes git requires, so it is refused for where it ends.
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
        // The base's size, 12, in 10 bytes; then the result's, 0, in 10.
        let padded = [&[0x8c][..], &[0x80; 8], &[0, 0x80], &[0x80; 8], &[0]].concat();

        assert_eq!(on_base(&padded).unwrap(), b"");
        // Bit 63 is the last a size holds: this base size is 2^63 + 12.
        assert_eq!(
            on_base(&[&[0x8c][..], &[0x80; 8], &[0x01, 0]].concat()),
            Err(DeltaError::WrongBase {
                declared: (1 << 63) + 12,
                actual: 12
            })
        );
        // Bit 64, in the tenth byte.
        assert_eq!(
            on_base(&[&[0x8c][..], &[0x80; 8], &[0x02, 0]].concat()),
            Err(DeltaError::SizeTooLong)
        );
    }

    #[test]
    fn refuses_a_size_of_more_than_10_bytes_which_git_cannot_read_back() {
        // 12 in 11 bytes, as the base's size and as the result's; then 12 in 20 bytes, and a
        // size whose eleventh byte holds bit 70.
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
        // A result of 2^49 bytes, claimed in 8 bytes: seven that hold no bits, then bit 49.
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

    // On 32 bits no `usize` holds 2^55: the size is refused as too large before any allocation,
    // as the test above shows of a size over the limit.
    #[cfg(target_pointer_width = "64")]
    #[test]
    fn refuses_a_result_no_allocator_can_hold_with_an_error_not_an_abort() {
        // A result of 2^55 bytes under no limit: more than any address space holds.
        let delta = [12, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x40];

        assert_eq!(
            on_base(&delta),
            Err(DeltaError::OutOfMemory { size: 1 << 55 })
        );
    }
}
