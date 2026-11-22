use crate::object::hex_digit;
use std::fmt;

pub(crate) const MAX_PAYLOAD: usize = 65516;

pub const MAX_PACKET: usize = MAX_PAYLOAD + LENGTH_BYTES;

const LENGTH_BYTES: usize = 4;

const FLUSH_LENGTH: usize = 0;
const DELIM_LENGTH: usize = 1;
const RESPONSE_END_LENGTH: usize = 2;

const SIDEBAND_HEAD_BYTES: usize = LENGTH_BYTES + 1;

const MAX_LINE: usize = 65523;

pub const FLUSH: &[u8] = b"0000";

pub const DELIM: &[u8] = b"0001";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PktError {
    TooLong { len: u64 },
    BadPacketSize { packet: usize },
    BadLength { at: usize },
    Truncated { at: usize },
    LineTooLong { at: usize, len: usize },
    TooMuch { at: usize },
    TooManyLines { at: usize },
    OutOfMemory,
    Invariant(&'static str),
}

impl PktError {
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

impl crate::CodedError for PktError {
    fn code(&self) -> &'static str {
        PktError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Line<'a> {
    Data(&'a [u8]),
    Delim,
    ResponseEnd,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Lines<'a> {
    pub lines: Vec<Line<'a>>,
    pub end: usize,
    pub flushed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bound {
    pub lines: usize,
    pub bytes: usize,
}

pub fn encode(data: &[u8]) -> Result<Vec<u8>, PktError> {
    if data.len() > MAX_PAYLOAD {
        return Err(PktError::TooLong {
            len: data.len() as u64,
        });
    }

    let mut out = Vec::new();
    let len = data
        .len()
        .checked_add(LENGTH_BYTES)
        .ok_or(PktError::Invariant("a line within the most past usize"))?;

    out.try_reserve_exact(len)
        .map_err(|_| PktError::OutOfMemory)?;
    frame(&mut out, &[], data)?;

    Ok(out)
}

fn frame(out: &mut Vec<u8>, head: &[u8], data: &[u8]) -> Result<(), PktError> {
    let len = head
        .len()
        .checked_add(data.len())
        .and_then(|len| len.checked_add(LENGTH_BYTES))
        .ok_or(PktError::Invariant("a line within the most past usize"))?;

    out.extend_from_slice(&length(len)?);
    out.extend_from_slice(head);
    out.extend_from_slice(data);

    Ok(())
}

pub(crate) fn length(len: usize) -> Result<[u8; LENGTH_BYTES], PktError> {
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

fn hex4(digits: &[u8]) -> Option<usize> {
    let &[a, b, c, d] = digits else {
        return None;
    };
    let digit = |d: u8| usize::try_from(char::from(d).to_digit(16)?).ok();

    Some((digit(a)? << 12) | (digit(b)? << 8) | (digit(c)? << 4) | digit(d)?)
}

pub fn read(buf: &[u8], start: usize, bound: Bound) -> Result<Lines<'_>, PktError> {
    read_counted(buf, start, bound).map_err(|(error, _)| error)
}

#[derive(Clone, Copy)]
pub(crate) enum Until {
    Flush,
    Packet,
    PacketOr(fn(&[u8]) -> bool),
}

pub(crate) fn read_counted(
    buf: &[u8],
    start: usize,
    bound: Bound,
) -> Result<Lines<'_>, (PktError, Bound)> {
    read_until(buf, start, bound, Until::Flush)
}

pub(crate) fn read_until(
    buf: &[u8],
    start: usize,
    bound: Bound,
    until: Until,
) -> Result<Lines<'_>, (PktError, Bound)> {
    let mut lines = Vec::new();
    let mut at = start;
    let mut bytes = 0usize;

    while let Some(head) = at
        .checked_add(LENGTH_BYTES)
        .and_then(|end| buf.get(at..end))
    {
        let before = Bound {
            lines: lines.len(),
            bytes,
        };
        let len = hex4(head).ok_or((PktError::BadLength { at }, before))?;

        if len > MAX_LINE {
            return Err((PktError::LineTooLong { at, len }, before));
        }

        let after_head = at.checked_add(LENGTH_BYTES).ok_or((
            PktError::Invariant("a line's length past the address space"),
            before,
        ))?;

        bytes = bytes
            .checked_add(len.max(LENGTH_BYTES))
            .filter(|&bytes| bytes <= bound.bytes)
            .ok_or((PktError::TooMuch { at }, before))?;

        if lines.len() >= bound.lines {
            return Err((PktError::TooManyLines { at }, before));
        }

        let counted = Bound {
            #[expect(
                clippy::arithmetic_side_effects,
                reason = "lines.len() is under bound.lines, checked just above"
            )]
            lines: lines.len() + 1,
            bytes,
        };

        match len {
            FLUSH_LENGTH => {
                return Ok(Lines {
                    lines,
                    end: after_head,
                    flushed: true,
                });
            }
            DELIM_LENGTH | RESPONSE_END_LENGTH => {
                lines
                    .try_reserve(1)
                    .map_err(|_| (PktError::OutOfMemory, counted))?;
                lines.push(if len == DELIM_LENGTH {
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
                let end = at
                    .checked_add(len)
                    .ok_or((PktError::Truncated { at }, counted))?;
                let line = buf
                    .get(after_head..end)
                    .filter(|_| len >= LENGTH_BYTES)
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

pub(crate) fn cut_short(buf: &[u8], at: usize) -> bool {
    let head = at
        .checked_add(LENGTH_BYTES)
        .and_then(|end| buf.get(at..end));

    head.and_then(hex4)
        .filter(|&len| len >= LENGTH_BYTES)
        .is_some_and(|len| at.checked_add(len).is_none_or(|end| end > buf.len()))
}

fn room(packet: usize) -> Result<usize, PktError> {
    packet
        .checked_sub(SIDEBAND_HEAD_BYTES)
        .filter(|&room| room > 0 && packet <= MAX_PACKET)
        .ok_or(PktError::BadPacketSize { packet })
}

pub fn sideband_packets(band: u8, data: &[u8], packet: usize) -> Result<Vec<u8>, PktError> {
    let room = room(packet)?;
    let len = data
        .len()
        .div_ceil(room)
        .checked_mul(SIDEBAND_HEAD_BYTES)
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

pub(crate) struct LineWriter<'a> {
    pub(crate) out: Option<&'a mut Vec<u8>>,
    pub(crate) len: usize,
}

impl LineWriter<'_> {
    fn count(&mut self, bytes: usize) -> Result<(), PktError> {
        self.len = self.len.checked_add(bytes).ok_or(PktError::OutOfMemory)?;

        if let Some(out) = &self.out
            && self.len > out.capacity()
        {
            return Err(PktError::Invariant(
                "the lines exceeded their measured length",
            ));
        }

        Ok(())
    }

    pub(crate) fn flush(&mut self) -> Result<(), PktError> {
        self.count(FLUSH.len())?;

        if let Some(out) = self.out.as_deref_mut() {
            out.extend_from_slice(FLUSH);
        }

        Ok(())
    }

    pub(crate) fn push_line(
        &mut self,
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

        for capability in capabilities {
            len = sum(capability)
                .and_then(|n| n.checked_add(1))
                .and_then(|n| n.checked_add(len))
                .ok_or(overflow)?;
        }

        len = len.checked_add(1).ok_or(overflow)?;

        if len > MAX_PAYLOAD {
            return Err(PktError::TooLong { len: len as u64 });
        }

        let total = len.checked_add(LENGTH_BYTES).ok_or(overflow)?;

        self.count(total)?;
        let Some(out) = self.out.as_deref_mut() else {
            return Ok(());
        };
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
        let packets = sideband_packets(1, &data, MAX_PACKET).unwrap();
        let all = [packets, FLUSH.to_vec()].concat();
        let read = read(&all, 0, ANY).unwrap();
        let mut back = Vec::new();

        assert_eq!(read.lines.len(), 3);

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
        let two = sideband_packets(1, b"abcdefg", 9).unwrap();
        let data: Vec<u8> = (0..2500u32).map(|i| i as u8).collect();
        let together = sideband_packets(1, &data, 1000).unwrap();

        assert_eq!(two, b"0009\x01abcd0008\x01efg");
        assert_eq!(two.capacity(), two.len());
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
        assert!(sideband_packets(2, b"x", 5).is_err());
        assert!(sideband_packets(2, b"x", MAX_PACKET + 1).is_err());
        assert_eq!(sideband_packets(2, b"x", 6).unwrap(), b"0006\x02x");
    }
}
