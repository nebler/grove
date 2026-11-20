//! Reads one pack three times, with the pack reader alone and with `Ingest` over it, lent the
//! pack and its bases as slices and filled in by the caller (`Ingest::new_filled`,
//! `Ingest::give_base_filled`), giving each the same answers, and checks that `Ingest` hands on
//! the same objects in the same order either way, keeps what a store keeps of each (every body
//! inflating to its object), ends the same way, and keeps each batch within its budget.
//!
//! An input is as the `pack` target's: two bytes and then the pack. The first byte's bit 0
//! writes the right checksum; bits 1-2 give the type an answer gives its base as; bits 5-7
//! choose the budget of a step, from 0 to no budget at all. The second byte holds four answers
//! of two bits each, used in turn when a base is asked for: 0 says there is none, 1 and 3 give
//! the base if this file knows it, 2 gives another object.
//!
//! This file may panic: a panic here is the fuzzer's finding. The crate may not.
#![no_main]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    Arrival, Batch, Content, Encoding, Ingest, IngestError, Limits, Next, ReadError, Reader, Step,
};
use grove_format::zlib;
use libfuzzer_sys::fuzz_target;
use sha1::{Digest, Sha1};

/// The `pack` target's limits.
const LIMITS: Limits = Limits {
    max_pack_bytes: 12 << 10,
    max_object_bytes: 64 << 10,
    max_objects: 64,
    max_total_bytes: 1 << 20,
    max_base_bytes: 256 << 10,
};

/// The budgets a step may have.
const BUDGETS: [usize; 8] = [0, 1, 64, 512, 4096, 16 << 10, 64 << 10, usize::MAX];

/// The bytes of the trailing SHA-1.
const TRAILER: usize = 20;

/// The file fuzz.sh commits, as its version `v`: 400 lines, one of them changed.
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

/// The answer to the `asked`th question for `id`, by the second byte: the base to give, if any.
fn answer(answers: u8, asked: u32, id: ObjectId) -> Option<Vec<u8>> {
    let bases: Vec<(ObjectId, Vec<u8>)> = (0..3)
        .map(version)
        .map(|data| (hash(ObjectType::Blob, &data), data))
        .collect();
    let known = bases.iter().find(|(base, _)| *base == id);
    let other = bases.iter().find(|(base, _)| *base != id);

    match ((answers >> (2 * (asked % 4))) & 3, known, other) {
        (1 | 3, Some((_, data)), _) | (2, _, Some((_, data))) => Some(data.clone()),
        _ => None,
    }
}

/// An object as a store keeps it: id, type, size, its stream if it came whole, its delta's
/// base, size and stream, and its data unless it is a blob. Every body `Ingest` keeps is
/// checked to inflate to the object; a resolved delta's is then left out.
type Kept = (
    ObjectId,
    ObjectType,
    usize,
    Option<Vec<u8>>,
    Option<(ObjectId, usize, Vec<u8>)>,
    Option<Vec<u8>>,
);

/// What the reader alone hands on, as a store would keep it, and how the read ended.
fn by_reader(pack: &[u8], given_as: ObjectType, answers: u8) -> (Vec<Kept>, Result<u32, ReadError>) {
    let mut kept = Vec::new();
    let mut reader = match Reader::new(pack, LIMITS) {
        Ok(reader) => reader,
        Err(error) => return (kept, Err(error)),
    };
    let mut asked = 0;

    loop {
        match reader.next() {
            Ok(Step::Object(o)) => {
                let (z, delta) = match o.encoding {
                    Some(Encoding::Whole(z)) => (Some(reader.pack()[z].to_vec()), None),
                    Some(Encoding::Delta(d)) => {
                        (None, Some((d.base, d.size, reader.pack()[d.z].to_vec())))
                    }
                    None => (None, None),
                };
                let data = (o.kind != ObjectType::Blob).then(|| o.data.clone());

                kept.push((o.id, o.kind, o.data.len(), z, delta, data));
            }
            Ok(Step::NeedBase(id)) => {
                let answered = match answer(answers, asked, id) {
                    Some(data) => reader.give_base(given_as, &data),
                    None => reader.no_base(),
                };

                asked += 1;

                if let Err(error) = answered {
                    return (kept, Err(error));
                }
            }
            Ok(Step::Done(count)) => return (kept, Ok(count)),
            Err(error) => return (kept, Err(error)),
        }
    }
}

/// What `Ingest` hands on, and how the read ended, and what it had charged then; each batch
/// checked against `budget`. The pack and its bases are filled in by the caller if `filled`.
fn by_ingest(
    pack: &[u8],
    given_as: ObjectType,
    answers: u8,
    budget: usize,
    filled: bool,
) -> (Vec<Kept>, Result<u32, IngestError>, u64) {
    let mut kept = Vec::new();
    let mut ingest = if filled {
        // `usize` is at most 64 bits on every target Rust has, so this cast loses nothing.
        Ingest::new_filled(pack.len() as u64, LIMITS, |copy| copy.copy_from_slice(pack))
    } else {
        Ingest::new(pack, LIMITS)
    };
    let mut asked = 0;

    // Each step hands on an object, asks for a base or ends: no read takes more steps than
    // twice the entries and once more.
    for _ in 0..=2 * LIMITS.max_objects + 1 {
        let Batch { objects, next } = match ingest.step(budget) {
            Ok(batch) => batch,
            Err(error) => {
                assert_eq!(ingest.step(budget), Err(error));
                return (kept, Err(error), ingest.charged());
            }
        };
        let bytes: usize = objects.iter().map(|o| o.bytes().unwrap()).sum();

        assert!(bytes <= budget || objects.len() == 1, "{bytes} bytes over {budget}");

        for o in objects {
            let z = match &o.arrival {
                Arrival::Whole => Some(o.z.clone()),
                Arrival::Delta(_) | Arrival::OwnBase => None,
            };
            let data = o.content.data().map(<[u8]>::to_vec);

            assert_eq!(o.content.data().is_none(), o.content == Content::Blob);

            // Every body a store keeps inflates to its object: a whole entry's stream, a delta's
            // result, and the result of a delta on its own base, which has no delta record.
            let inflated = zlib::inflate(&o.z, o.size).unwrap();

            assert_eq!(inflated.used, o.z.len());
            assert_eq!(hash(o.content.kind(), &inflated.data), o.id);

            let delta = match o.arrival {
                Arrival::Delta(d) => Some((d.base, d.size, d.z)),
                Arrival::Whole | Arrival::OwnBase => None,
            };

            kept.push((o.id, o.content.kind(), o.size, z, delta, data));
        }

        match next {
            Next::More => {}
            Next::NeedBase(id) => {
                let answered = match answer(answers, asked, id) {
                    Some(data) if filled => {
                        ingest.give_base_filled(given_as, data.len() as u64, |copy| {
                            copy.copy_from_slice(&data)
                        })
                    }
                    Some(data) => ingest.give_base(given_as, &data),
                    None => ingest.no_base(),
                };

                asked += 1;

                if let Err(error) = answered {
                    return (kept, Err(error), ingest.charged());
                }
            }
            Next::Done(count) => return (kept, Ok(count), ingest.charged()),
        }
    }

    panic!("more steps than a pack of {} entries takes", LIMITS.max_objects);
}

fuzz_target!(|input: &[u8]| {
    let [flags, answers, pack @ ..] = input else {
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
    let (alone, ended) = by_reader(&pack, given_as, *answers);
    // A delta on its own base is `Arrival::OwnBase`: neither a stream of the pack's nor a delta,
    // as the reader gives it.
    let lent = by_ingest(&pack, given_as, *answers, budget, false);

    assert_eq!(by_ingest(&pack, given_as, *answers, budget, true), lent);

    let (ingested, ingest_ended, _) = lent;
    // A batch, and an object held back for the next, are never handed on when the read fails.
    assert!(ingested.len() <= alone.len());

    assert_eq!(ingested[..], alone[..ingested.len()]);
    assert_eq!(ingest_ended, ended.map_err(IngestError::Read));

    if ended.is_ok() {
        assert_eq!(ingested.len(), alone.len());
    }
});
