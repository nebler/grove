//! pkt-lines: git's framing for its protocol, and side-band packets inside them.
//!
//! A pkt-line is its length as four hex digits, the four counted, then that many bytes less four:
//!
//! ```text
//! 0006a\n     the line "a\n"
//! 0000        flush: the end of a section
//! 0001        delim: between the parts of a section (protocol v2)
//! 0002        response end: the end of a response (protocol v2's servers send it; none takes it
//!             in a request)
//! ```
//!
//! A side-band packet is a pkt-line whose first byte says which band it is on: 1 for pack data,
//! 2 for progress and 3 for an error.
//!
//! What is read comes from whoever pushed, so the reader is bounded: it stops with an error at a
//! number of lines or bytes the caller sets, before it keeps any more of them.

use crate::object::hex_digit;
use std::fmt;

/// git's LARGE_PACKET_DATA_MAX less the length: a packet is at most 65,520 bytes, its length
/// included.
pub(crate) const MAX_PAYLOAD: usize = 65516;

/// The largest side-band packet: one pkt-line of the most bytes there can be.
pub const MAX_PACKET: usize = MAX_PAYLOAD + 4;

/// The longest line git reads, its length included. git writes at most 65,520 bytes, but reads
/// a payload into a buffer of 65,520 that also holds a NUL after it: 65,519 bytes of payload.
/// `git upload-pack` and `git receive-pack` take a line of 65,523 and refuse one of 65,524 with
/// "protocol error: bad line length 65520" (git 2.50; `tests/pktline.rs` asks the git at hand).
const MAX_LINE: usize = 65523;

/// The flush-pkt, which ends a section.
pub const FLUSH: &[u8] = b"0000";

/// The delim-pkt, which separates the parts of a protocol v2 section.
pub const DELIM: &[u8] = b"0001";

/// Why pkt-lines could not be written or read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PktError {
    /// A line to write is over 65,516 bytes, the most a pkt-line holds. A `u64`, so that
    /// [`check_encode_len`] says it of any length, past what a `usize` holds included.
    TooLong { len: u64 },
    /// A side-band packet size that leaves no room for data, or is over [`MAX_PACKET`].
    BadPacketSize { packet: usize },
    /// The four bytes at `at` are not four hex digits.
    BadLength { at: usize },
    /// The line at `at` claims more bytes than there are, or a length of 3 or less that is
    /// neither a flush nor a delim.
    Truncated { at: usize },
    /// The line at `at` claims a length of `len`, over the 65,523 bytes git reads.
    LineTooLong { at: usize, len: usize },
    /// The line at `at` takes the lines past the caller's bound of bytes.
    TooMuch { at: usize },
    /// The line at `at` is one more than the caller's bound of lines (the flush and delims
    /// count): told apart from [`PktError::TooMuch`] so that a caller can say which bound it set
    /// was crossed.
    TooManyLines { at: usize },
    /// No memory could be had for a line to write, or for the lines read.
    OutOfMemory,
    /// This module's own invariant broke: `what` says which. No input reaches it; it is an
    /// error rather than a panic, or a fallback that would read as valid input, all the same.
    Invariant(&'static str),
}

impl PktError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
    pub fn code(&self) -> &'static str {
        match *self {
            Self::TooLong { .. } => "pktline.too_long",
            Self::BadPacketSize { .. } => "pktline.bad_packet_size",
            Self::BadLength { .. } => "pktline.bad_length",
            Self::Truncated { .. } => "pktline.truncated",
            Self::LineTooLong { .. } => "pktline.line_too_long",
            Self::TooMuch { .. } => "pktline.too_much",
            Self::TooManyLines { .. } => "pktline.too_many_lines",
            Self::OutOfMemory => "pktline.out_of_memory",
            Self::Invariant(_) => "pktline.invariant",
        }
    }
}

impl fmt::Display for PktError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            Self::TooLong { len } => write!(f, "a pkt-line of {len} bytes is over {MAX_PAYLOAD}"),
            Self::BadPacketSize { packet } => write!(f, "side-band packets of {packet} bytes"),
            Self::BadLength { at } => write!(f, "bad pkt-line length at {at}"),
            Self::Truncated { at } => write!(f, "truncated pkt-line at {at}"),
            Self::LineTooLong { at, len } => {
                write!(
                    f,
                    "pkt-line at {at} of {len} bytes, over the {MAX_LINE} git reads"
                )
            }
            Self::TooMuch { at } => write!(f, "pkt-lines over the bound at {at}"),
            Self::TooManyLines { at } => write!(f, "more pkt-lines than the bound counts at {at}"),
            Self::OutOfMemory => write!(f, "no memory for pkt-lines"),
            Self::Invariant(what) => write!(f, "the pkt-line reader is broken: {what}"),
        }
    }
}

impl std::error::Error for PktError {}

// A pkt-line error wraps no other. Its limits are the caller's bound on what is read, of bytes
// and of lines; the longest line is git's, not the caller's.
impl crate::CodedError for PktError {
    fn code(&self) -> &'static str {
        PktError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        match self {
            Self::TooMuch { .. } | Self::TooManyLines { .. } => true,
            Self::TooLong { .. }
            | Self::BadPacketSize { .. }
            | Self::BadLength { .. }
            | Self::Truncated { .. }
            | Self::LineTooLong { .. }
            | Self::OutOfMemory
            | Self::Invariant(_) => false,
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::BadLength { .. } | Self::Truncated { .. } | Self::LineTooLong { .. } => {
                crate::Blame::Input
            }
            Self::TooMuch { .. } | Self::TooManyLines { .. } => crate::Blame::Limit,
            Self::TooLong { .. }
            | Self::BadPacketSize { .. }
            | Self::OutOfMemory
            | Self::Invariant(_) => crate::Blame::Host,
        }
    }
}

/// One pkt-line as read: its payload, a delim, or a response end (`0002`), which git's reader
/// tells from a delim (`PACKET_READ_RESPONSE_END`). The payload borrows from the buffer read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Line<'a> {
    Data(&'a [u8]),
    Delim,
    ResponseEnd,
}

/// What [`read`] found. The lines borrow from the buffer it read (`'a`): nothing is copied.
#[derive(Debug, PartialEq, Eq)]
pub struct Lines<'a> {
    /// The lines read. A push's commands and a v0/v1 fetch's sections, which `crate::request`
    /// reads up to any packet that is not data, keep the delim or response end they ended at as
    /// their last line.
    pub lines: Vec<Line<'a>>,
    /// Where the next byte after the lines (and their flush) is.
    pub end: usize,
    /// Whether a flush ended the lines, rather than the end of the buffer.
    pub flushed: bool,
}

/// The bound on what [`read`] takes: each line counts as one, and as its bytes (a flush and a
/// delim as 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bound {
    pub lines: usize,
    pub bytes: usize,
}

impl Bound {
    /// The most bytes of a buffer, from where a read within this bound starts, that the read
    /// looks at: its bytes, and the four of one more length, which a line past the bound is
    /// refused by. A read of only that much of a longer buffer reads the same lines, counts the
    /// same and fails alike ([`crate::request::read_push`], `read_v2` and `read_v1` too, which
    /// read within one bound from the body's start). A binding whose body is not in this
    /// program's memory (a WebAssembly binding's lies in JavaScript's) copies no more of it, so
    /// that a push's pack, which follows its commands, is not copied to read them.
    pub fn reach(self) -> usize {
        self.bytes.saturating_add(4)
    }
}

/// Encodes `data` as one pkt-line.
///
/// ```
/// use grove_format::pktline::{FLUSH, encode};
///
/// let mut request = encode(b"command=ls-refs\n")?;
///
/// request.extend_from_slice(FLUSH);
/// assert_eq!(request, b"0014command=ls-refs\n0000");
/// # Ok::<(), grove_format::pktline::PktError>(())
/// ```
///
/// # Errors
///
/// [`PktError::TooLong`] for data over 65,516 bytes, which git would refuse to read, and
/// [`PktError::OutOfMemory`] if the line cannot be held.
pub fn encode(data: &[u8]) -> Result<Vec<u8>, PktError> {
    // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
    check_encode_len(data.len() as u64)?;

    let mut out = Vec::new();
    let len = data
        .len()
        .checked_add(4)
        .ok_or(PktError::Invariant("a line within the most past usize"))?;

    out.try_reserve_exact(len)
        .map_err(|_| PktError::OutOfMemory)?;
    frame(&mut out, &[], data)?;

    Ok(out)
}

/// What [`encode`] says of data of `len` bytes from its length alone: the error of data too long
/// for one line, or nothing. A binding whose data is not in this program's memory asks it before
/// it copies the data in, so that data too long is refused as `encode` refuses it, however long,
/// and never copied.
///
/// # Errors
///
/// [`PktError::TooLong`] for a length over 65,516 bytes.
pub fn check_encode_len(len: u64) -> Result<(), PktError> {
    if usize::try_from(len).map_or(true, |len| len > MAX_PAYLOAD) {
        Err(PktError::TooLong { len })
    } else {
        Ok(())
    }
}

/// Writes into `out` a pkt-line of `head` then `data`, which together are at most
/// [`MAX_PAYLOAD`] bytes. `out` has room for it: nothing is allocated here.
fn frame(out: &mut Vec<u8>, head: &[u8], data: &[u8]) -> Result<(), PktError> {
    let len = head
        .len()
        .checked_add(data.len())
        .and_then(|len| len.checked_add(4))
        .ok_or(PktError::Invariant("a line within the most past usize"))?;

    out.extend_from_slice(&length(len)?);
    out.extend_from_slice(head);
    out.extend_from_slice(data);

    Ok(())
}

/// `len` as the four lowercase hex digits of a pkt-line's length, in an array.
pub(crate) fn length(len: usize) -> Result<[u8; 4], PktError> {
    // The callers keep a line within MAX_PACKET, which four hex digits hold.
    let [high, low] = u16::try_from(len)
        .map_err(|_| PktError::Invariant("a line past four hex digits"))?
        .to_be_bytes();

    Ok([
        hex_digit(high >> 4),
        hex_digit(high & 15),
        hex_digit(low >> 4),
        hex_digit(low & 15),
    ])
}

/// The value of four hex digits, as git's `packet_length` reads them: all four must be digits.
fn hex4(digits: &[u8]) -> Option<usize> {
    let &[a, b, c, d] = digits else {
        return None;
    };
    let digit = |d: u8| usize::try_from(char::from(d).to_digit(16)?).ok();

    Some((digit(a)? << 12) | (digit(b)? << 8) | (digit(c)? << 4) | digit(d)?)
}

/// Reads pkt-lines from `buf`, from `start` up to the first flush or the end of `buf`.
///
/// Each line is counted against `bound` before it is kept, so a buffer of a million empty lines
/// is refused after `bound.lines` of them rather than held. Its bytes are counted first: a line
/// that crosses both bounds is [`PktError::TooMuch`].
///
/// # Errors
///
/// A [`PktError`]: a length that is not four hex digits, a line longer than git reads, a line
/// cut short, or more than the bound.
pub fn read(buf: &[u8], start: usize, bound: Bound) -> Result<Lines<'_>, PktError> {
    read_counted(buf, start, bound).map_err(|(error, _)| error)
}

/// Which packet ends a reading of lines.
#[derive(Clone, Copy)]
pub(crate) enum Until {
    /// The first flush: a delim and a response end are lines (a protocol v2 request, whose
    /// parser says what each means where it is).
    Flush,
    /// The first packet that is not data, a flush, a delim or a response end, as git's readers of
    /// a push's commands and of a v0/v1 fetch stop at whatever `packet_reader_read` does not call
    /// a line. A delim or a response end is kept as the last line.
    Packet,
    /// As [`Until::Packet`], or the first data line `last` says is the last, which is kept: a
    /// v0/v1 negotiation's `done`, after which git reads nothing.
    PacketOr(fn(&[u8]) -> bool),
}

/// [`read`], whose refusal also says what had been counted against `bound` by then, each line
/// one and its bytes, so that a caller charges the work done before the refusal. A line refused
/// for its length or for a bound is not counted: nothing of it was read. A line counted and then
/// found cut short is, as is one there was no memory to keep.
pub(crate) fn read_counted(
    buf: &[u8],
    start: usize,
    bound: Bound,
) -> Result<Lines<'_>, (PktError, Bound)> {
    read_until(buf, start, bound, Until::Flush)
}

/// [`read_counted`], up to the packet `until` names rather than the first flush, or the end of
/// `buf`.
pub(crate) fn read_until(
    buf: &[u8],
    start: usize,
    bound: Bound,
    until: Until,
) -> Result<Lines<'_>, (PktError, Bound)> {
    // One for each line read: it grows with the input, so it is reserved fallibly.
    let mut lines = Vec::new();
    let mut at = start;
    let mut bytes = 0usize;

    // A start past the address space has no line after it, as one past the end of `buf`.
    while let Some(head) = at.checked_add(4).and_then(|end| buf.get(at..end)) {
        // What was counted before this line.
        let before = Bound {
            lines: lines.len(),
            bytes,
        };
        let len = hex4(head).ok_or((PktError::BadLength { at }, before))?;

        if len > MAX_LINE {
            return Err((PktError::LineTooLong { at, len }, before));
        }

        // The 4 bytes of `head` are in `buf`.
        let after_head = at.checked_add(4).ok_or((
            PktError::Invariant("a line's length past the address space"),
            before,
        ))?;

        // A flush or a delim takes its 4 bytes, whatever its length says. A count past the
        // address space is past any bound.
        bytes = bytes
            .checked_add(len.max(4))
            .filter(|&bytes| bytes <= bound.bytes)
            .ok_or((PktError::TooMuch { at }, before))?;

        if lines.len() >= bound.lines {
            return Err((PktError::TooManyLines { at }, before));
        }

        // From here this line is counted, with its bytes.
        let counted = Bound {
            #[expect(
                clippy::arithmetic_side_effects,
                reason = "lines.len() is under bound.lines, checked just above"
            )]
            lines: lines.len() + 1,
            bytes,
        };

        match len {
            0 => {
                return Ok(Lines {
                    lines,
                    end: after_head,
                    flushed: true,
                });
            }
            1 | 2 => {
                lines
                    .try_reserve(1)
                    .map_err(|_| (PktError::OutOfMemory, counted))?;
                lines.push(if len == 1 {
                    Line::Delim
                } else {
                    Line::ResponseEnd
                });
                at = after_head;

                match until {
                    Until::Flush => {}
                    Until::Packet | Until::PacketOr(_) => {
                        return Ok(Lines {
                            lines,
                            end: at,
                            flushed: false,
                        });
                    }
                }
            }
            _ => {
                // A line ending past the address space ends past `buf` too.
                let end = at
                    .checked_add(len)
                    .ok_or((PktError::Truncated { at }, counted))?;
                let line = buf
                    .get(after_head..end)
                    .filter(|_| len >= 4)
                    .ok_or((PktError::Truncated { at }, counted))?;

                lines
                    .try_reserve(1)
                    .map_err(|_| (PktError::OutOfMemory, counted))?;
                lines.push(Line::Data(line));
                at = end;

                match until {
                    Until::Flush | Until::Packet => {}
                    Until::PacketOr(last) => {
                        if last(line) {
                            return Ok(Lines {
                                lines,
                                end: at,
                                flushed: false,
                            });
                        }
                    }
                }
            }
        }
    }

    Ok(Lines {
        lines,
        end: at,
        flushed: false,
    })
}

/// Whether the packet at `at` in `buf` is cut short: its four hex digits say 4 bytes or more, and
/// `buf` ends before them. git peeks at the first packet of a request (protocol v2) and of a
/// v0/v1 negotiation allowing the input to end there, and takes such a packet, as it takes no
/// packet at all, for the input's end; a length of 3 or less is refused all the same.
pub(crate) fn cut_short(buf: &[u8], at: usize) -> bool {
    let head = at.checked_add(4).and_then(|end| buf.get(at..end));

    head.and_then(hex4)
        .filter(|&len| len >= 4)
        .is_some_and(|len| at.checked_add(len).is_none_or(|end| end > buf.len()))
}

/// Wraps `data` in side-band packets of at most `packet` bytes on `band` (1 data, 2 progress,
/// 3 error). Each packet is made as the iterator is read, so the packets of a large pack are
/// never all held at once.
///
/// The iterator borrows `data` (`'a`): it slices it as it goes. Each packet is an allocation of
/// its own size that may fail: then the iterator gives [`PktError::OutOfMemory`] for it.
///
/// # Errors
///
/// [`PktError::BadPacketSize`] for a `packet` of 5 bytes or less (no room for data) or over
/// [`MAX_PACKET`].
pub fn sideband(
    band: u8,
    data: &[u8],
    packet: usize,
) -> Result<impl Iterator<Item = Result<Vec<u8>, PktError>> + '_, PktError> {
    let room = room(packet)?;

    Ok(data.chunks(room).map(move |chunk| {
        let mut out = Vec::new();
        let len = chunk
            .len()
            .checked_add(5)
            .ok_or(PktError::Invariant("a packet within the most past usize"))?;

        out.try_reserve_exact(len)
            .map_err(|_| PktError::OutOfMemory)?;
        frame(&mut out, &[band], chunk)?;

        Ok(out)
    }))
}

/// The data a side-band packet of `packet` bytes holds: 4 bytes of length and 1 of band, then
/// data.
fn room(packet: usize) -> Result<usize, PktError> {
    packet
        .checked_sub(5)
        .filter(|&room| room > 0 && packet <= MAX_PACKET)
        .ok_or(PktError::BadPacketSize { packet })
}

/// The packets [`sideband`] makes of `data`, one after another in one buffer, allocated once at
/// its length: for a caller that sends them together, such as a pack streamed a chunk at a time,
/// which then makes one buffer a chunk rather than one a packet.
///
/// # Errors
///
/// [`PktError::BadPacketSize`] as [`sideband`] gives it, and [`PktError::OutOfMemory`] if the
/// buffer cannot be had.
pub fn sideband_packets(band: u8, data: &[u8], packet: usize) -> Result<Vec<u8>, PktError> {
    let room = room(packet)?;
    // Each packet adds 5 bytes to its data. More than usize::MAX in all is more than memory holds.
    let len = data
        .len()
        .div_ceil(room)
        .checked_mul(5)
        .and_then(|heads| heads.checked_add(data.len()))
        .ok_or(PktError::OutOfMemory)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len)
        .map_err(|_| PktError::OutOfMemory)?;

    for chunk in data.chunks(room) {
        frame(&mut out, &[band], chunk)?;
    }

    Ok(out)
}

/// Writes into `out` one pkt-line of `parts` one after another, then, if there are any,
/// a NUL and `capabilities` separated by spaces, each the concatenation of its parts; then a
/// newline. The room is reserved first, fallibly.
pub(crate) fn push_line(
    out: &mut Vec<u8>,
    parts: &[&[u8]],
    capabilities: &[&[&[u8]]],
) -> Result<(), PktError> {
    let overflow = PktError::Invariant("a line's parts past usize");
    let sum = |parts: &[&[u8]]| {
        parts
            .iter()
            .try_fold(0usize, |n, part| n.checked_add(part.len()))
    };
    let mut len = sum(parts).ok_or(overflow)?;

    // Each capability, and a NUL before the first or a space before each other.
    for capability in capabilities {
        len = sum(capability)
            .and_then(|n| n.checked_add(1))
            .and_then(|n| n.checked_add(len))
            .ok_or(overflow)?;
    }

    // The newline.
    len = len.checked_add(1).ok_or(overflow)?;

    if len > MAX_PAYLOAD {
        // As in `encode`: the cast loses nothing.
        return Err(PktError::TooLong { len: len as u64 });
    }

    let total = len.checked_add(4).ok_or(overflow)?;

    out.try_reserve(total).map_err(|_| PktError::OutOfMemory)?;
    out.extend_from_slice(&length(total)?);

    for part in parts {
        out.extend_from_slice(part);
    }

    for (i, capability) in capabilities.iter().enumerate() {
        out.push(if i == 0 { 0 } else { b' ' });

        for part in *capability {
            out.extend_from_slice(part);
        }
    }

    out.push(b'\n');

    Ok(())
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

    const ANY: Bound = Bound {
        lines: usize::MAX,
        bytes: usize::MAX,
    };

    fn data(line: &str) -> Line<'_> {
        Line::Data(line.as_bytes())
    }

    #[test]
    fn encodes_a_line_with_its_4_hex_digit_length() {
        assert_eq!(encode(b"a\n").unwrap(), b"0006a\n");
        assert_eq!(encode(b"").unwrap(), b"0004");
        assert_eq!(encode(&[0, 1]).unwrap(), b"0006\x00\x01");
        assert_eq!(encode(&[0; MAX_PAYLOAD]).unwrap().len(), MAX_PACKET);
        assert_eq!(
            encode(&[0; MAX_PAYLOAD + 1]),
            Err(PktError::TooLong { len: 65517 })
        );
    }

    #[test]
    fn reads_lines_up_to_the_flush_and_a_delim_as_delim() {
        let buf = b"0006a\n0005b00010000rest";
        let read = read(buf, 0, ANY).unwrap();

        assert_eq!(read.lines, [data("a\n"), data("b"), Line::Delim]);
        assert!(read.flushed);
        assert_eq!(&buf[read.end..], b"rest");
    }

    #[test]
    fn stops_at_the_end_without_a_flush() {
        let read = read(b"0006a\n", 0, ANY).unwrap();

        assert_eq!(read.lines, [data("a\n")]);
        assert!(!read.flushed);
        assert_eq!(read.end, 6);
    }

    #[test]
    fn refuses_a_bad_length_and_a_truncated_line() {
        assert_eq!(read(b"zzzz", 0, ANY), Err(PktError::BadLength { at: 0 }));
        assert_eq!(read(b"00+5a", 0, ANY), Err(PktError::BadLength { at: 0 }));
        assert_eq!(read(b"0009ab", 0, ANY), Err(PktError::Truncated { at: 0 }));
        assert_eq!(read(b"0003", 0, ANY), Err(PktError::Truncated { at: 0 }));
    }

    #[test]
    fn reads_a_line_of_65523_bytes_and_refuses_one_of_65524_as_git_does() {
        let line =
            |total: usize| [format!("{total:04x}").as_bytes(), &vec![b'a'; total - 4]].concat();

        assert_eq!(read(&line(65523), 0, ANY).unwrap().lines.len(), 1);
        assert_eq!(
            read(&line(65524), 0, ANY),
            Err(PktError::LineTooLong { at: 0, len: 65524 })
        );
        // Refused for its length before its bytes are looked for: there are none here.
        assert_eq!(
            read(b"ffff", 0, ANY),
            Err(PktError::LineTooLong { at: 0, len: 0xffff })
        );
    }

    #[test]
    fn reads_0002_as_a_response_end_and_a_payload_of_0001_as_data() {
        assert_eq!(read(b"0002", 0, ANY).unwrap().lines, [Line::ResponseEnd]);
        assert_eq!(read(b"00080001", 0, ANY).unwrap().lines, [data("0001")]);
    }

    #[test]
    fn a_reading_until_any_packet_stops_after_a_delim_or_a_response_end_and_keeps_it() {
        // After the packet that ends the section, bytes that are no pkt-line: a push's pack.
        for (packet, line) in [(&b"0001"[..], Line::Delim), (b"0002", Line::ResponseEnd)] {
            let buf = [&b"0006a\n"[..], packet, b"PACK"].concat();
            let read = read_until(&buf, 0, ANY, Until::Packet).unwrap();

            assert_eq!(
                read,
                Lines {
                    lines: vec![data("a\n"), line],
                    end: 10,
                    flushed: false,
                }
            );
        }

        assert_eq!(
            read_until(b"0006a\n0000PACK", 0, ANY, Until::Packet).unwrap(),
            Lines {
                lines: vec![data("a\n")],
                end: 10,
                flushed: true,
            }
        );
    }

    #[test]
    fn a_reading_until_a_last_line_stops_after_it_and_reads_nothing_more() {
        let done = |line: &[u8]| line == b"done\n";
        let buf = b"0009have\n0009done\n0003";

        assert_eq!(
            read_until(buf, 0, ANY, Until::PacketOr(done)).unwrap(),
            Lines {
                lines: vec![data("have\n"), data("done\n")],
                end: 18,
                flushed: false,
            }
        );
        assert_eq!(read(buf, 0, ANY), Err(PktError::Truncated { at: 18 }));
    }

    #[test]
    fn a_packet_is_cut_short_where_its_length_says_more_than_there_is_and_is_4_or_more() {
        assert!(cut_short(b"0009do", 0));
        assert!(cut_short(b"00000005", 4));
        assert!(!cut_short(b"x0004", 1));
        assert!(!cut_short(b"0005a", 0));
        assert!(!cut_short(b"0003", 0));
        assert!(!cut_short(b"0002", 0));
        assert!(!cut_short(b"zzzz", 0));
        // No length at all: no packet, not one cut short.
        assert!(!cut_short(b"000", 0));
        assert!(!cut_short(b"", 0));
    }

    #[test]
    fn reads_nothing_from_a_start_past_the_end() {
        let read = read(b"0006a\n", 100, ANY).unwrap();

        assert_eq!(read.lines, []);
        assert!(!read.flushed);
        assert_eq!(read.end, 100);
    }

    #[test]
    fn refuses_lines_past_the_bound_counting_the_flush() {
        let buf = b"0005a0005b0000";
        let lines = |lines| Bound {
            lines,
            bytes: usize::MAX,
        };
        let bytes = |bytes| Bound {
            lines: usize::MAX,
            bytes,
        };

        assert!(read(buf, 0, lines(3)).is_ok());
        // The flush, at 10, is the third line and the 14th byte.
        assert_eq!(
            read(buf, 0, lines(2)),
            Err(PktError::TooManyLines { at: 10 })
        );
        assert!(read(buf, 0, bytes(14)).is_ok());
        assert_eq!(read(buf, 0, bytes(13)), Err(PktError::TooMuch { at: 10 }));
    }

    #[test]
    fn splits_side_band_data_into_packets_of_at_most_65520_bytes() {
        let data = vec![7u8; 150_000];
        let packets: Vec<Vec<u8>> = sideband(1, &data, MAX_PACKET)
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let all = [packets.concat(), FLUSH.to_vec()].concat();
        let read = read(&all, 0, ANY).unwrap();
        let mut back = Vec::new();

        assert_eq!(packets.len(), 3);
        assert!(packets.iter().all(|p| p.len() <= MAX_PACKET));

        for line in read.lines {
            match line {
                Line::Data([1, rest @ ..]) => back.extend_from_slice(rest),
                Line::Data(_) | Line::Delim | Line::ResponseEnd => {
                    panic!("not a band 1 packet: {line:?}")
                }
            }
        }

        assert_eq!(back, data);
    }

    #[test]
    fn side_band_packets_in_one_buffer_are_the_packets_one_after_another() {
        // Packets of 9 bytes hold 4 of data after their length and band: two packets, the
        // second of the 3 bytes left.
        let two = sideband_packets(1, b"abcdefg", 9).unwrap();
        let data: Vec<u8> = (0..2500u32).map(|i| i as u8).collect();
        let together = sideband_packets(1, &data, 1000).unwrap();

        assert_eq!(two, b"0009\x01abcd0008\x01efg");
        assert_eq!(two.capacity(), two.len());
        // 995 bytes a packet: three packets, 15 bytes more than the data, the last of 510.
        assert_eq!((together.len(), together.capacity()), (2515, 2515));
        assert_eq!(&together[..5], b"03e8\x01");
        assert_eq!(&together[1000..1005], b"03e8\x01");
        assert_eq!(&together[2000..2005], b"0203\x01");
        assert_eq!(&together[2005..], &data[1990..]);
        assert_eq!(sideband_packets(2, b"", 1000), Ok(Vec::new()));
        assert_eq!(
            sideband_packets(2, b"x", 5),
            Err(PktError::BadPacketSize { packet: 5 })
        );
    }

    #[test]
    fn refuses_a_side_band_packet_size_with_no_room_or_over_the_most() {
        assert!(sideband(2, b"x", 5).is_err());
        assert!(sideband(2, b"x", MAX_PACKET + 1).is_err());
        assert_eq!(
            sideband(2, b"x", 6).unwrap().collect::<Vec<_>>(),
            [Ok(b"0006\x02x".to_vec())]
        );
    }
}
