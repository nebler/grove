//! zlib as git uses it: every object, and every pack entry, is compressed on its own.
//!
//! A zlib stream is a 2-byte header, deflate's compressed blocks and a 4-byte Adler-32 of what
//! they make. In a pack the streams follow each other with nothing between them, so where one
//! ends is known only by inflating it.
//!
//! Inflating is bounded: each stream is meant to make a size the caller already knows (an object
//! header's or a pack entry's), and making one byte more than that is an error, so 30 bytes that
//! inflate to a gigabyte never get to hold more than the size they claimed.

use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};
use std::fmt;

/// The most output allocated before the stream has shown it makes that much. An object's size
/// is known, so the output is allocated to fit at once, up to this; past it, it grows as the
/// stream fills it, so a size a pack only claims costs nothing until the bytes are there.
const FIRST_CHUNK: usize = 1 << 20;

/// Why a stream could not be inflated or deflated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZlibError {
    /// The bytes are not a zlib stream, or its checksum is wrong.
    Corrupt,
    /// The input ends before the stream does.
    Truncated,
    /// The stream makes more than the `size` it should.
    TooLarge { size: usize },
    /// The stream makes fewer bytes than the size it should.
    WrongSize { made: usize, size: usize },
    /// zlib's encoder failed. It does not for input in memory, but its API can say so.
    Deflate,
    /// No memory could be had for `size` bytes of output.
    OutOfMemory { size: usize },
    /// zlib said it read more input than it was given. It does not; it is an error rather than
    /// a panic, or a fallback that would read as valid input, all the same.
    Invariant,
}

impl ZlibError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
    pub fn code(&self) -> &'static str {
        match *self {
            Self::Corrupt => "zlib.corrupt",
            Self::Truncated => "zlib.truncated",
            Self::TooLarge { .. } => "zlib.too_large",
            Self::WrongSize { .. } => "zlib.wrong_size",
            Self::Deflate => "zlib.deflate",
            Self::OutOfMemory { .. } => "zlib.out_of_memory",
            Self::Invariant => "zlib.invariant",
        }
    }
}

impl fmt::Display for ZlibError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::Corrupt => write!(f, "not a zlib stream, or a corrupt one"),
            Self::Truncated => write!(f, "zlib stream cut short"),
            Self::TooLarge { size } => {
                write!(f, "zlib stream makes more than the {size} bytes it should")
            }
            Self::WrongSize { made, size } => {
                write!(f, "zlib stream makes {made} bytes, expected {size}")
            }
            Self::Deflate => write!(f, "zlib could not compress"),
            Self::Invariant => write!(f, "zlib read past its input"),
            Self::OutOfMemory { size } => write!(f, "no memory for {size} bytes of zlib output"),
        }
    }
}

impl std::error::Error for ZlibError {}

// None of these wraps another error, and none is a limit the caller set.
impl crate::CodedError for ZlibError {
    fn code(&self) -> &'static str {
        ZlibError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Corrupt | Self::Truncated | Self::TooLarge { .. } | Self::WrongSize { .. } => {
                crate::Blame::Input
            }
            Self::Deflate | Self::OutOfMemory { .. } | Self::Invariant => crate::Blame::Host,
        }
    }
}

/// One stream inflated.
#[derive(Debug, PartialEq, Eq)]
pub struct Inflated {
    /// What the stream makes: exactly the size asked for, in an allocation of at most one byte
    /// more.
    pub data: Vec<u8>,
    /// How many bytes of the input the stream took. In a pack, the next entry starts there.
    pub used: usize,
}

/// Inflates the zlib stream at the start of `input`, which must make exactly `size` bytes.
/// Bytes after the stream are left alone: `used` says where it ended.
///
/// # Errors
///
/// [`ZlibError::TooLarge`] as soon as the stream makes byte `size + 1`, so the output is never
/// allocated past `size + 1` bytes. [`ZlibError::OutOfMemory`] if even that cannot be had.
/// [`ZlibError::WrongSize`] for a stream that ends short of `size`, and
/// [`ZlibError::Corrupt`] or [`ZlibError::Truncated`] for one that cannot be read to its end.
pub fn inflate(input: &[u8], size: usize) -> Result<Inflated, ZlibError> {
    inflate_from(
        &mut Decompress::new(true),
        input,
        size,
        FIRST_CHUNK,
        size.saturating_add(1),
    )
}

/// Inflates, as [`inflate`] does, a stream that [`measure`] or [`inflate`] has already found to
/// make exactly `size` bytes, a size the caller has checked against its limit: its output is
/// allocated at once, exactly `size` bytes, rather than grown from 1 MiB. Grown, an object of 32
/// MiB costs 63 MiB of allocations of six sizes, which an allocator may keep resident after they
/// are freed; at once, one of the object's own size, which the next object of that size reuses.
///
/// # Errors
///
/// As [`inflate`]'s: a stream that does not make `size` bytes is refused all the same.
pub fn inflate_sized(input: &[u8], size: usize) -> Result<Inflated, ZlibError> {
    inflate_sized_with(&mut Decompress::new(true), input, size)
}

pub(crate) fn inflate_sized_with(
    z: &mut Decompress,
    input: &[u8],
    size: usize,
) -> Result<Inflated, ZlibError> {
    inflate_from(z, input, size, size, size)
}

/// [`inflate`], with the output allocated at most `first` bytes at first and `room` in all.
fn inflate_from(
    z: &mut Decompress,
    input: &[u8],
    size: usize,
    first: usize,
    room: usize,
) -> Result<Inflated, ZlibError> {
    let mut out = Vec::new();
    z.reset(true);
    reserve(&mut out, room.min(first))?;

    loop {
        let before = (z.total_in(), z.total_out());
        let rest = usize::try_from(before.0)
            .ok()
            .and_then(|used| input.get(used..))
            .ok_or(ZlibError::Invariant)?;
        // It writes into `out`'s spare room and lengthens it by what it made: nothing is
        // zeroed first.
        let status = if out.len() == size {
            // The trailer may still be unread. Catch an excess byte without growing the output.
            z.decompress(rest, &mut [0], FlushDecompress::None)
        } else {
            z.decompress_vec(rest, &mut out, FlushDecompress::None)
        }
        .map_err(|_| ZlibError::Corrupt)?;
        let made = out.len();

        if made > size || z.total_out() > u64::try_from(size).map_err(|_| ZlibError::Invariant)? {
            return Err(ZlibError::TooLarge { size });
        }

        if status == Status::StreamEnd {
            if made != size {
                return Err(ZlibError::WrongSize { made, size });
            }

            let used = usize::try_from(z.total_in()).map_err(|_| ZlibError::Invariant)?;

            return Ok(Inflated { data: out, used });
        }

        if made == out.capacity() && made < size {
            // The output is full and the stream goes on: give it twice the room, up to `room`.
            reserve(&mut out, room.min(made.saturating_mul(2)))?;
        } else if (z.total_in(), z.total_out()) == before {
            // There is room for output and none was made: the input has run out.
            return Err(ZlibError::Truncated);
        }
    }
}

/// The bytes [`measure`] inflates into at a time, on the stack: deflate's window, so each call
/// can make as much as one back-reference copies.
const SCRATCH: usize = 32 << 10;

/// Checks that the zlib stream at the start of `input` makes exactly `size` bytes, as
/// [`inflate`] does, and returns how many bytes of `input` it took; but keeps none of what it
/// makes. The output goes through a buffer of 32 KiB on the stack, overwritten at each call, so
/// a stream of any size costs the same memory: a pack's first pass learns where each whole entry
/// ends without holding the object.
///
/// It reads the same input as [`inflate`] and stops where it does, at byte `size + 1` of output,
/// so it fails where [`inflate`] does, with the same error.
///
/// # Errors
///
/// As [`inflate`]'s, but for [`ZlibError::OutOfMemory`], which it never returns: it allocates
/// nothing but `flate2`'s fixed working memory.
pub fn measure(input: &[u8], size: usize) -> Result<usize, ZlibError> {
    measure_chunks(&mut Decompress::new(true), input, size, |_| Ok(()))
}

/// As `measure`, copying the start of the output into `head`.
pub(crate) fn measure_head(
    z: &mut Decompress,
    input: &[u8],
    size: usize,
    mut head: &mut [u8],
) -> Result<usize, ZlibError> {
    measure_chunks(z, input, size, |chunk| {
        let len = chunk.len().min(head.len());
        let (dest, remaining) = std::mem::take(&mut head)
            .split_at_mut_checked(len)
            .ok_or(ZlibError::Invariant)?;
        head = remaining;
        dest.copy_from_slice(chunk.get(..len).ok_or(ZlibError::Invariant)?);
        Ok(())
    })
}

/// As `measure`, visiting the chunks of output while they are in the scratch buffer.
pub(crate) fn measure_chunks(
    z: &mut Decompress,
    input: &[u8],
    size: usize,
    mut visit: impl FnMut(&[u8]) -> Result<(), ZlibError>,
) -> Result<usize, ZlibError> {
    z.reset(true);
    let mut scratch = [0u8; SCRATCH];
    // One byte more than `size`, as in `inflate`: a stream that makes too much is caught by
    // having made that byte. A `u64`, as zlib counts its output, holds it whatever `size` is.
    let size_out = u64::try_from(size).map_err(|_| ZlibError::Invariant)?;
    let room = size_out.checked_add(1).ok_or(ZlibError::Invariant)?;

    loop {
        let before = (z.total_in(), z.total_out());
        let rest = usize::try_from(before.0)
            .ok()
            .and_then(|used| input.get(used..))
            .ok_or(ZlibError::Invariant)?;
        // What is left of the room, at most the scratch buffer: at least 1, since `made` is at
        // most `size` here.
        let left = room.checked_sub(before.1).ok_or(ZlibError::Invariant)?;
        let len = usize::try_from(left).map_or(SCRATCH, |left| left.min(SCRATCH));
        let out = scratch.get_mut(..len).ok_or(ZlibError::Invariant)?;
        let status = z
            .decompress(rest, out, FlushDecompress::None)
            .map_err(|_| ZlibError::Corrupt)?;
        let made = z.total_out();

        if made > size_out {
            return Err(ZlibError::TooLarge { size });
        }

        let written = made
            .checked_sub(before.1)
            .and_then(|len| usize::try_from(len).ok())
            .ok_or(ZlibError::Invariant)?;
        visit(out.get(..written).ok_or(ZlibError::Invariant)?)?;

        if status == Status::StreamEnd {
            if made != size_out {
                let made = usize::try_from(made).map_err(|_| ZlibError::Invariant)?;

                return Err(ZlibError::WrongSize { made, size });
            }

            return usize::try_from(z.total_in()).map_err(|_| ZlibError::Invariant);
        }

        // Nothing read and nothing made, with room to make at least a byte: the input has run
        // out. Otherwise the next call goes on, overwriting the buffer.
        if (z.total_in(), made) == before {
            return Err(ZlibError::Truncated);
        }
    }
}

/// Inflates the start of the zlib stream `input` into `out` until `out` is full, the stream
/// ends, or the input runs out. Returns how many bytes it made, and whether the input ran out
/// first. It allocates nothing but `flate2`'s fixed working memory.
pub(crate) fn inflate_start(input: &[u8], out: &mut [u8]) -> Result<(usize, bool), ZlibError> {
    let mut z = Decompress::new(true);

    loop {
        let before = (z.total_in(), z.total_out());
        let rest = usize::try_from(before.0)
            .ok()
            .and_then(|used| input.get(used..))
            .ok_or(ZlibError::Invariant)?;
        let room = usize::try_from(before.1)
            .ok()
            .and_then(|made| out.get_mut(made..))
            .ok_or(ZlibError::Invariant)?;
        let status = z
            .decompress(rest, room, FlushDecompress::None)
            .map_err(|_| ZlibError::Corrupt)?;
        let made = usize::try_from(z.total_out()).map_err(|_| ZlibError::Invariant)?;

        if status == Status::StreamEnd || made == out.len() {
            return Ok((made, false));
        }

        if (z.total_in(), z.total_out()) == before {
            return Ok((made, true));
        }
    }
}

/// Gives `out` room for `len` bytes in all. The room is reserved exactly, not doubled as a
/// `Vec` grows by itself, so an object of 1.5 MiB is not handed on in 2 MiB; and an allocation
/// that fails is an error, not an abort.
fn reserve(out: &mut Vec<u8>, len: usize) -> Result<(), ZlibError> {
    out.try_reserve_exact(len.saturating_sub(out.len()))
        .map_err(|_| ZlibError::OutOfMemory { size: len })
}

/// The level [`deflate`] compresses at. `flate2`'s pure-Rust backend at level 1 stores about a
/// tenth more than zlib's level 1 for the same objects; at level
/// 2 slightly less, for about a third more time deflating. A store keeps these bodies and sends
/// them on in every fetch, so the smaller is worth the time.
const LEVEL: u32 = 2;

/// The most `len` bytes deflate to, as zlib's `compressBound` reckons it: the bytes, five more
/// for each 16 KiB stored block that holds them, and the stream's header and checksum. `None`
/// past the address space. `flate2`'s backend writes a stored block where a compressed one would
/// be larger, so it stays within this too.
pub(crate) fn deflate_bound(len: usize) -> Option<usize> {
    len.checked_add(len >> 12)?
        .checked_add(len >> 14)?
        .checked_add(len >> 25)?
        .checked_add(13)
}

/// Compresses `data` at level 2 (`LEVEL`) into one allocation of `deflate_bound` of its
/// length, reserved at once and written once: the stream is never moved to a larger allocation
/// as it grows, so what it costs is that bound, not twice the output. Should the encoder ever
/// need more, which no known input makes it, the output grows by the bound of what is left of
/// `data`; a test reaches that growth by reserving less at first (`deflate_into`).
///
/// # Errors
///
/// [`ZlibError::Deflate`] if zlib's encoder fails, which it does not for data in memory, and
/// [`ZlibError::OutOfMemory`] if the output cannot be held.
pub fn deflate(data: &[u8]) -> Result<Vec<u8>, ZlibError> {
    deflate_with(&mut compressor(), data)
}

pub(crate) fn compressor() -> Compress {
    Compress::new(Compression::new(LEVEL), true)
}

pub(crate) fn deflate_with(z: &mut Compress, data: &[u8]) -> Result<Vec<u8>, ZlibError> {
    let bound = deflate_bound(data.len()).ok_or(ZlibError::OutOfMemory { size: usize::MAX })?;

    deflate_into(z, data, bound)
}

/// [`deflate`], reserving `first` bytes for the output at first: [`deflate`] reserves the bound,
/// which no input outgrows, and a test reserves less, to reach the growth that follows.
fn deflate_into(z: &mut Compress, data: &[u8], first: usize) -> Result<Vec<u8>, ZlibError> {
    z.reset();
    let mut out = Vec::new();
    let room = |len: usize| deflate_bound(len).ok_or(ZlibError::OutOfMemory { size: usize::MAX });

    reserve(&mut out, first)?;

    loop {
        let before = (z.total_in(), z.total_out());
        let rest = usize::try_from(before.0)
            .ok()
            .and_then(|used| data.get(used..))
            .ok_or(ZlibError::Invariant)?;
        // It writes into `out`'s spare room and lengthens it by what it made.
        let status = z
            .compress_vec(rest, &mut out, FlushCompress::Finish)
            .map_err(|_| ZlibError::Deflate)?;

        match status {
            Status::StreamEnd => return Ok(out),
            Status::Ok | Status::BufError => {}
        }

        if out.len() == out.capacity() {
            let more = out
                .len()
                .checked_add(room(rest.len())?)
                .ok_or(ZlibError::OutOfMemory { size: usize::MAX })?;

            reserve(&mut out, more)?;
        } else if (z.total_in(), z.total_out()) == before {
            // There is room for output and the encoder made none: it is stuck.
            return Err(ZlibError::Deflate);
        }
    }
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

    fn deflated(data: &[u8]) -> Vec<u8> {
        deflate(data).unwrap()
    }

    #[test]
    fn inflates_what_it_deflated_and_says_where_the_stream_ends() {
        let data = b"hello, hello, hello";
        let stream = [deflated(data), b"next".to_vec()].concat();
        let inflated = inflate(&stream, data.len()).unwrap();

        assert_eq!(inflated.data, data);
        assert_eq!(&stream[inflated.used..], b"next");
    }

    #[test]
    fn deflates_into_one_allocation_of_its_bound_that_no_input_outgrows() {
        // Bytes no compressor shrinks, from a fixed sequence, at every length to 600 and at
        // lengths that end blocks; and runs a compressor shrinks.
        let mut seed = 7u64;
        let noise: Vec<u8> = (0..(1 << 20) + 300)
            .map(|_| {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                (seed >> 56) as u8
            })
            .collect();
        let lengths =
            (0..600).chain([16 << 10, (31 << 10) + 1, 64 << 10, 1 << 20, (1 << 20) + 300]);

        for len in lengths {
            for data in [&noise[..len], &vec![b'a'; len]] {
                let z = deflated(data);

                assert_eq!(z.capacity(), deflate_bound(len).unwrap(), "{len} bytes");
                assert_eq!(inflate(&z, len).unwrap().data, data, "{len} bytes");
            }
        }

        // The bound is zlib's compressBound: 1 MiB is 1 MiB, 256, 64 and 13 bytes.
        assert_eq!(deflate_bound(1 << 20), Some((1 << 20) + 256 + 64 + 13));
        assert_eq!(deflate_bound(usize::MAX), None);
    }

    #[test]
    fn grows_its_output_past_a_first_reservation_too_small_into_the_stream_one_allocation_makes() {
        // Bytes no compressor shrinks, from a fixed sequence, and a run a compressor shrinks.
        let mut x = 1u32;
        let noise: Vec<u8> = (0..100_000)
            .map(|_| {
                x = x.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                (x >> 16) as u8
            })
            .collect();
        let run = vec![b'a'; 100_000];

        for data in [&noise, &run] {
            let grown = deflate_into(&mut compressor(), data, 1).unwrap();
            let mut back = Vec::new();

            std::io::Read::read_to_end(&mut flate2::read::ZlibDecoder::new(&grown[..]), &mut back)
                .unwrap();

            assert_eq!((&grown, &back), (&deflated(data), data));
        }
    }

    #[test]
    fn reused_codecs_produce_the_same_streams_as_fresh_ones() {
        let mut encoder = compressor();
        let mut decoder = Decompress::new(true);

        for bytes in [b"".as_slice(), b"similar similar similar", b"similar again"] {
            let reused = deflate_with(&mut encoder, bytes).unwrap();
            assert_eq!(reused, deflate(bytes).unwrap());
            assert_eq!(
                inflate_sized_with(&mut decoder, &reused, bytes.len()).unwrap(),
                Inflated {
                    data: bytes.to_vec(),
                    used: reused.len()
                }
            );
        }
    }

    #[test]
    fn deflates_at_level_2_smaller_than_at_level_1() {
        // Text of the kind git stores: lines that repeat with a counter in them.
        let text: Vec<u8> = (0..20_000)
            .flat_map(|i| format!("line {i}: the quick brown fox, {}\n", i % 97).into_bytes())
            .collect();
        let mut level1 = Compress::new(Compression::new(1), true);
        let mut one = Vec::with_capacity(text.len());

        level1
            .compress_vec(&text, &mut one, FlushCompress::Finish)
            .unwrap();

        let two = deflated(&text);

        assert_eq!(&two[..2], [0x78, 0x5e], "the header of a level of 2 to 5");
        assert!(two.len() < one.len(), "{} against {}", two.len(), one.len());
    }

    #[test]
    fn inflates_an_empty_stream() {
        assert_eq!(inflate(&deflated(b""), 0).unwrap().data, b"");
    }

    #[test]
    fn grows_the_output_past_the_first_chunk() {
        let data: Vec<u8> = (0..3 * FIRST_CHUNK as u32).map(|i| (i % 7) as u8).collect();

        assert_eq!(inflate(&deflated(&data), data.len()).unwrap().data, data);
    }

    #[test]
    fn hands_on_an_object_in_an_allocation_of_its_own_size_and_one_byte() {
        let data = vec![3u8; 3 << 19];
        let inflated = inflate(&deflated(&data), data.len()).unwrap().data;

        assert_eq!(inflated, data);
        assert!(
            inflated.capacity() <= data.len() + 1,
            "{}",
            inflated.capacity()
        );
    }

    #[test]
    fn inflates_a_stream_of_a_known_size_into_one_allocation_of_that_size() {
        let data = vec![5u8; 3 << 20];
        let z = deflated(&data);
        let inflated = inflate_sized(&z, data.len()).unwrap();

        assert_eq!(
            (inflated.data.capacity(), inflated.used),
            (3 << 20, z.len())
        );
        assert_eq!(inflated.data, data);
        assert_eq!(inflate_sized(&z, 10), Err(ZlibError::TooLarge { size: 10 }));
    }

    #[test]
    fn refuses_a_stream_whose_adler_32_is_wrong() {
        let mut stream = deflated(b"hello, hello");
        let last = stream.len() - 1;

        stream[last] ^= 1;
        assert_eq!(inflate(&stream, 12), Err(ZlibError::Corrupt));
    }

    #[test]
    fn refuses_a_stream_that_makes_more_than_its_size() {
        let zeros = deflated(&vec![0; 1 << 20]);

        assert_eq!(inflate(&zeros, 10), Err(ZlibError::TooLarge { size: 10 }));
        assert_eq!(inflate(&zeros, 0), Err(ZlibError::TooLarge { size: 0 }));
    }

    #[test]
    fn refuses_a_stream_that_makes_less_than_its_size() {
        assert_eq!(
            inflate(&deflated(b"hi"), 1000),
            Err(ZlibError::WrongSize {
                made: 2,
                size: 1000
            })
        );
    }

    #[test]
    fn measures_where_a_stream_ends_and_refuses_what_inflate_refuses() {
        let zeros = deflated(&vec![0; 3 << 20]);
        let stream = [zeros.clone(), b"next".to_vec()].concat();
        let mut wrong = zeros.clone();
        let last = wrong.len() - 1;

        wrong[last] ^= 1;

        assert_eq!(measure(&stream, 3 << 20), Ok(zeros.len()));
        assert_eq!(measure(&deflated(b""), 0), Ok(2 + 6));
        assert_eq!(
            measure(&zeros, (3 << 20) - 1),
            Err(ZlibError::TooLarge {
                size: (3 << 20) - 1
            })
        );
        assert_eq!(measure(&zeros, 0), Err(ZlibError::TooLarge { size: 0 }));
        assert_eq!(
            measure(&zeros, (3 << 20) + 1),
            Err(ZlibError::WrongSize {
                made: 3 << 20,
                size: (3 << 20) + 1
            })
        );
        assert_eq!(measure(&wrong, 3 << 20), Err(ZlibError::Corrupt));
        assert_eq!(measure(&zeros[..last], 3 << 20), Err(ZlibError::Truncated));
        assert_eq!(measure(b"not zlib at all", 5), Err(ZlibError::Corrupt));
    }

    #[test]
    fn refuses_a_stream_cut_short_or_not_a_stream() {
        let stream = deflated(b"some bytes to compress");

        for end in 0..stream.len() {
            assert!(
                inflate(&stream[..end], 22).is_err(),
                "prefix of {end} bytes"
            );
        }

        assert_eq!(inflate(b"not zlib at all", 5), Err(ZlibError::Corrupt));
    }
}
