//! zlib as git uses it: every object, and every pack entry, is compressed on its own.
//!
//! A zlib stream is a 2-byte header, deflate's compressed blocks and a 4-byte Adler-32 of what
//! they make. In a pack the streams follow each other with nothing between them, so where one
//! ends is known only by inflating it.
//!
//! Inflating is bounded: each stream is meant to make a size the caller already knows (an object
//! header's or a pack entry's), and making one byte more than that is an error, so 30 bytes that
//! inflate to a gigabyte never get to hold more than the size they claimed.

use flate2::{Compression, Decompress, FlushDecompress, Status};
use std::fmt;
use std::io::Write;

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
            Self::OutOfMemory { size } => write!(f, "no memory for {size} bytes of zlib output"),
        }
    }
}

impl std::error::Error for ZlibError {}

/// One stream inflated.
#[derive(Debug, Clone, PartialEq, Eq)]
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
    // One byte more than `size`, so that a stream that makes too much is caught by having made
    // that byte, not by guessing from what is left of the input.
    let room = size.saturating_add(1);
    let mut out = Vec::new();

    grow(&mut out, room.min(FIRST_CHUNK))?;

    let mut z = Decompress::new(true);

    loop {
        let (before_in, before_out) = (z.total_in(), z.total_out());
        // Both totals are at most the lengths of `input` and `out`, which are `usize`s.
        let (used, made) = (before_in as usize, before_out as usize);
        let status = z
            .decompress(
                input.get(used..).unwrap_or_default(),
                out.get_mut(made..).unwrap_or_default(),
                FlushDecompress::None,
            )
            .map_err(|_| ZlibError::Corrupt)?;
        let made = z.total_out() as usize;

        if made > size {
            return Err(ZlibError::TooLarge { size });
        }

        if status == Status::StreamEnd {
            if made != size {
                return Err(ZlibError::WrongSize { made, size });
            }

            out.truncate(made);

            return Ok(Inflated {
                data: out,
                used: z.total_in() as usize,
            });
        }

        if made == out.len() {
            // The output is full and the stream goes on: give it twice the room, up to `room`.
            let len = room.min(out.len().saturating_mul(2));

            grow(&mut out, len)?;
        } else if (z.total_in(), z.total_out()) == (before_in, before_out) {
            // There is room for output and none was made: the input has run out.
            return Err(ZlibError::Truncated);
        }
    }
}

/// Makes `out` `len` bytes long, zeros after what it holds. The room is reserved exactly, not
/// doubled as a `Vec` grows by itself, so an object of 1.5 MiB is not handed on in 2 MiB; and
/// an allocation that fails is an error, not an abort.
fn grow(out: &mut Vec<u8>, len: usize) -> Result<(), ZlibError> {
    out.try_reserve_exact(len.saturating_sub(out.len()))
        .map_err(|_| ZlibError::OutOfMemory { size: len })?;
    out.resize(len, 0);

    Ok(())
}

/// Compresses `data` at level 1: fast, since storage is cheap and pushes are not.
///
/// # Errors
///
/// [`ZlibError::Deflate`] if zlib's encoder fails, which it does not for data in memory.
pub fn deflate(data: &[u8]) -> Result<Vec<u8>, ZlibError> {
    let mut z = flate2::write::ZlibEncoder::new(
        Vec::with_capacity(data.len() / 2 + 64),
        Compression::fast(),
    );

    z.write_all(data).map_err(|_| ZlibError::Deflate)?;
    z.finish().map_err(|_| ZlibError::Deflate)
}

#[cfg(test)]
mod tests {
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
