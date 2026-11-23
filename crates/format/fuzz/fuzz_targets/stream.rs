#![no_main]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{Batch, Content, DeltaBase, IngestError, Limits, Next, ReadError, Stream};
use libfuzzer_sys::fuzz_target;
use sha1::{Digest, Sha1};

const LIMITS: Limits = Limits {
    max_pack_bytes: 12 << 10,
    max_object_bytes: 64 << 10,
    max_objects: 64,
    max_total_bytes: 1 << 20,
    max_base_bytes: 256 << 10,
};

const BUDGETS: [usize; 8] = [0, 1, 64, 512, 4096, 16 << 10, 64 << 10, usize::MAX];

const PIECES: [usize; 4] = [1, 7, 4096, usize::MAX];

const CACHES: [usize; 4] = [0, 1 << 10, 64 << 10, 256 << 10];

const TRAILER: usize = 20;

fn version(v: usize) -> Vec<u8> {
    let mut text = String::new();

    for i in 0..400 {
        if v > 0 && i == 50 * v {
            text.push_str(&format!("edited {v}\n"));
        } else {
            text.push_str(&format!("line {i}\n"));
        }
    }

    text.into_bytes()
}

fn answer(answers: u8, id: ObjectId) -> Option<Vec<u8>> {
    let bases: Vec<(ObjectId, Vec<u8>)> = (0..3)
        .map(version)
        .map(|data| (hash(ObjectType::Blob, &data), data))
        .collect();
    let known = bases.iter().find(|(base, _)| *base == id);
    let other = bases.iter().find(|(base, _)| *base != id);

    let slot = id.0[0] % 4;

    match ((answers >> (2 * slot)) & 3, known, other) {
        (1 | 3, Some((_, data)), _) | (2, _, Some((_, data))) => Some(data.clone()),
        _ => None,
    }
}

type Kept = (
    ObjectId,
    ObjectType,
    usize,
    std::ops::Range<usize>,
    Option<DeltaBase>,
    Option<Vec<u8>>,
);

struct Read {
    kept: Vec<Kept>,
    end: Result<u32, IngestError>,
}

struct Run<'a> {
    pack: &'a [u8],
    stream: Stream,
    stored: Vec<u8>,
    kept: Vec<Kept>,
    given_as: ObjectType,
    answers: u8,
    budget: usize,
}

impl Run<'_> {
    fn hand_on(&mut self, batch: Batch) {
        let bytes: usize = batch.objects.iter().map(|o| o.bytes().unwrap()).sum();

        assert!(
            bytes <= self.budget || batch.objects.len() == 1,
            "{bytes} bytes over {}",
            self.budget
        );

        for o in batch.objects {
            assert_eq!(o.content.data().is_none(), o.content == Content::Blob);
            assert!(12 <= o.entry.start && o.entry.start < o.entry.end);
            assert!(o.entry.end <= self.stored.len());

            if let Some(data) = o.content.data() {
                assert_eq!((hash(o.content.kind(), data), data.len()), (o.id, o.size));
            }

            if let Some(DeltaBase::At(at)) = o.base {
                assert!(
                    at != o.entry.start && self.kept.iter().any(|k| k.3.start == at),
                    "a base at {at} that was not handed on before its delta at {}",
                    o.entry.start
                );
            }

            let data = o.content.data().map(<[u8]>::to_vec);

            self.kept
                .push((o.id, o.content.kind(), o.size, o.entry, o.base, data));
        }
    }

    fn answer(&mut self, next: Next) -> Result<(), IngestError> {
        match next {
            Next::Read { at, len } => {
                assert!(
                    len > 0 && at + len <= self.stored.len(),
                    "a read of {at}+{len} past {}",
                    self.stored.len()
                );

                let bytes = self.stored[at..at + len].to_vec();

                self.stream.read(&bytes)
            }
            Next::NeedBase(id) => match answer(self.answers, id) {
                Some(data) => self.stream.give_base(self.given_as, &data),
                None => self.stream.no_base(),
            },
            Next::More | Next::Done(_) => Ok(()),
        }
    }

    fn fed(&mut self, piece: usize) -> Result<(), IngestError> {
        let pack = self.pack;

        for part in pack.chunks(piece.clamp(1, pack.len().max(1))) {
            let mut rest = part;

            for _ in 0..=2 * part.len() + 4 * LIMITS.max_objects as usize + 4 {
                let batch = self.stream.feed(rest, self.budget)?;

                self.stored.extend_from_slice(&rest[..batch.used]);
                rest = &rest[batch.used..];

                let next = batch.next;

                assert!(
                    !matches!(next, Next::NeedBase(_) | Next::Done(_)),
                    "{next:?} while fed"
                );
                self.hand_on(batch);
                self.answer(next)?;

                if rest.is_empty() && next == Next::More {
                    break;
                }
            }

            assert!(rest.is_empty(), "a piece it never took");
        }

        Ok(())
    }

    fn finished(&mut self) -> Result<u32, IngestError> {
        for _ in 0..64 * LIMITS.max_objects + 64 {
            let batch = self.stream.finish(self.budget)?;
            let next = batch.next;

            self.hand_on(batch);

            if let Next::Done(count) = next {
                return Ok(count);
            }

            self.answer(next)?;
        }

        panic!(
            "more calls than a pack of {} entries takes",
            LIMITS.max_objects
        );
    }
}

fn read(
    pack: &[u8],
    given_as: ObjectType,
    answers: u8,
    budget: usize,
    piece: usize,
    cache: usize,
) -> Read {
    let mut run = Run {
        pack,
        stream: Stream::new(Limits {
            max_base_bytes: cache,
            ..LIMITS
        }),
        stored: Vec::new(),
        kept: Vec::new(),
        given_as,
        answers,
        budget,
    };
    let end = run.fed(piece).and_then(|()| run.finished());

    if let Err(error) = end {
        assert_eq!(run.stream.finish(budget).map(|b| b.next), Err(error));
        assert_eq!(run.stream.bytes(), Some(0));
    }

    assert!(run.stream.counts().peak_base_bytes <= cache);

    Read {
        kept: run.kept,
        end,
    }
}

fn a_limit_rereads_reach(end: &Result<u32, IngestError>) -> bool {
    matches!(end, Err(IngestError::Read(ReadError::TotalTooLarge { .. })))
}

fuzz_target!(|input: &[u8]| {
    let [flags, answers, shape, pack @ ..] = input else {
        return;
    };
    let mut pack = pack.to_vec();

    if flags & 1 == 1 && pack.len() >= TRAILER {
        let end = pack.len() - TRAILER;
        let sum = Sha1::digest(&pack[..end]);

        pack[end..].copy_from_slice(&sum);
    }

    let given_as = [
        ObjectType::Blob,
        ObjectType::Commit,
        ObjectType::Tree,
        ObjectType::Tag,
    ][usize::from((flags >> 1) & 3)];
    let budget = BUDGETS[usize::from(flags >> 5)];
    let piece = PIECES[usize::from(shape & 3)];
    let cache = CACHES[usize::from((shape >> 2) & 3)];
    let whole = read(
        &pack,
        given_as,
        *answers,
        usize::MAX,
        usize::MAX,
        LIMITS.max_base_bytes,
    );
    let pieces = read(&pack, given_as, *answers, budget, piece, cache);

    let shorter = pieces.kept.len().min(whole.kept.len());

    assert_eq!(pieces.kept[..shorter], whole.kept[..shorter]);

    if !(a_limit_rereads_reach(&pieces.end) && !a_limit_rereads_reach(&whole.end)) {
        assert_eq!(pieces.end, whole.end);
    }

    if pieces.end.is_ok() {
        assert_eq!(pieces.kept, whole.kept);
    }
});
