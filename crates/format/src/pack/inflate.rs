use crate::zlib::ZlibError;
use flate2::{Decompress, FlushDecompress, Status};
use sha1::{Digest, Sha1};

const SCRATCH: usize = 32 << 10;

const FIRST_ROOM: usize = 1 << 20;

pub(super) enum Sink {
    Keep(Vec<u8>),
    Whole(Sha1, Option<Vec<u8>>),
}

pub(super) struct Inflating {
    pub(super) sink: Sink,
    size: usize,
    made: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Taken {
    More,
    Ended { used: usize },
}

impl Inflating {
    pub(super) fn new(z: &mut Decompress, sink: Sink, size: usize) -> Self {
        z.reset(true);

        Self {
            sink,
            size,
            made: 0,
        }
    }

    pub(super) fn bytes(&self) -> usize {
        match &self.sink {
            Sink::Keep(data) | Sink::Whole(_, Some(data)) => data.capacity(),
            Sink::Whole(_, None) => 0,
        }
    }

    pub(super) fn take(&mut self, z: &mut Decompress, input: &[u8]) -> Result<Taken, ZlibError> {
        let mut used = 0usize;
        let scratch: &mut [u8] = match self.sink {
            Sink::Keep(_) | Sink::Whole(_, Some(_)) => &mut [],
            Sink::Whole(_, None) => &mut [0; SCRATCH],
        };

        loop {
            let rest = input.get(used..).ok_or(ZlibError::Invariant)?;
            let before = (z.total_in(), z.total_out());
            let status = match &mut self.sink {
                Sink::Keep(out) | Sink::Whole(_, Some(out)) if out.len() >= self.size => {
                    z.decompress(rest, &mut [0], FlushDecompress::None)
                }
                Sink::Keep(out) | Sink::Whole(_, Some(out)) => {
                    room_in(out, self.size)?;
                    z.decompress_vec(rest, out, FlushDecompress::None)
                }
                Sink::Whole(_, None) => {
                    let left = self
                        .size
                        .checked_sub(self.made)
                        .ok_or(ZlibError::Invariant)?;
                    let room = left
                        .checked_add(1)
                        .map_or(SCRATCH, |room| room.min(SCRATCH));
                    let out = scratch.get_mut(..room).ok_or(ZlibError::Invariant)?;

                    z.decompress(rest, out, FlushDecompress::None)
                }
            };
            let read = since(z.total_in(), before.0)?;
            let wrote = since(z.total_out(), before.1)?;

            let start = self.made;
            self.made = start
                .checked_add(wrote)
                .filter(|&made| made <= self.size)
                .ok_or(ZlibError::TooLarge { size: self.size })?;
            used = used.checked_add(read).ok_or(ZlibError::Invariant)?;

            if let Sink::Whole(sha, data) = &mut self.sink {
                let piece = match data {
                    Some(out) => out.get(start..self.made),
                    None => scratch.get(..wrote),
                };
                sha.update(piece.ok_or(ZlibError::Invariant)?);
            }

            let status = status.map_err(|_| self.broken())?;

            if status == Status::StreamEnd {
                if self.made != self.size {
                    return Err(ZlibError::WrongSize {
                        made: self.made,
                        size: self.size,
                    });
                }

                return Ok(Taken::Ended { used });
            }

            if read == 0 && wrote == 0 {
                return if used == input.len() {
                    Ok(Taken::More)
                } else {
                    Err(ZlibError::Corrupt)
                };
            }
        }
    }
}

impl Inflating {
    fn broken(&self) -> ZlibError {
        if self.made == self.size {
            ZlibError::TooLarge { size: self.size }
        } else {
            ZlibError::Corrupt
        }
    }
}

fn since(now: u64, before: u64) -> Result<usize, ZlibError> {
    now.checked_sub(before)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or(ZlibError::Invariant)
}

fn room_in(out: &mut Vec<u8>, size: usize) -> Result<(), ZlibError> {
    if out.len() < out.capacity() {
        return Ok(());
    }

    let want = if out.is_empty() {
        size.min(FIRST_ROOM)
    } else {
        size
    };
    let more = want.checked_sub(out.len()).ok_or(ZlibError::Invariant)?;

    out.try_reserve_exact(more)
        .map_err(|_| ZlibError::OutOfMemory { size: want })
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
    use crate::zlib::deflate;

    fn kept(sink: Sink) -> Vec<u8> {
        match sink {
            Sink::Keep(data) | Sink::Whole(_, Some(data)) => data,
            Sink::Whole(_, None) => Vec::new(),
        }
    }

    #[test]
    fn inflates_a_stream_fed_a_byte_at_a_time_and_says_where_it_ends() {
        let data: Vec<u8> = (0..100_000u32).map(|n| (n % 251) as u8).collect();
        let stream = [deflate(&data).unwrap(), b"next".to_vec()].concat();
        let mut z = Decompress::new(true);
        let mut inflating = Inflating::new(&mut z, Sink::Keep(Vec::new()), data.len());
        let mut at = 0;

        let end = loop {
            match inflating.take(&mut z, &stream[at..=at]).unwrap() {
                Taken::More => at += 1,
                Taken::Ended { used } => break at + used,
            }
        };

        assert_eq!(&stream[end..], b"next");
        assert_eq!(kept(inflating.sink), data);
    }

    #[test]
    fn refuses_a_stream_that_makes_more_or_less_than_its_size() {
        let four = deflate(b"four").unwrap();
        let sinks: [fn() -> Sink; 3] = [
            || Sink::Keep(Vec::new()),
            || Sink::Whole(Sha1::new(), None),
            || Sink::Whole(Sha1::new(), Some(Vec::new())),
        ];

        for sink in sinks {
            let mut z = Decompress::new(true);

            assert_eq!(
                Inflating::new(&mut z, sink(), 3).take(&mut z, &four),
                Err(ZlibError::TooLarge { size: 3 })
            );
            assert_eq!(
                Inflating::new(&mut z, sink(), 5).take(&mut z, &four),
                Err(ZlibError::WrongSize { made: 4, size: 5 })
            );
        }
    }
}
