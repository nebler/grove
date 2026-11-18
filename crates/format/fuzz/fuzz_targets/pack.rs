//! Feeds the pack reader a pack and the caller's answers, both chosen by the fuzzer, and checks
//! what must hold whatever they are.
//!
//! An input is two bytes and then the pack. Bit 0 of the first byte says "write the right
//! checksum at the pack's end", so a pack the fuzzer has changed gets past the checksum and
//! into the reader. The second byte holds four answers of two bits each, used in turn when the
//! reader asks for a base: 0 says there is none, 1 and 3 give the base if this file knows it,
//! 2 gives another object.
//!
//! This file may panic: a panic here is the fuzzer's finding. The reader may not.
#![no_main]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{Limits, Reader, Step};
use libfuzzer_sys::fuzz_target;
use sha1::{Digest, Sha1};

/// Small limits, so the fuzzer reaches them.
const LIMITS: Limits = Limits {
    max_object_bytes: 64 << 10,
    max_objects: 64,
    max_total_bytes: 1 << 20,
    max_base_bytes: 256 << 10,
};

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

/// The blobs the seed corpus's thin packs are deltas against, each with its id.
fn bases() -> Vec<(ObjectId, Vec<u8>)> {
    (0..3)
        .map(version)
        .map(|data| (hash(ObjectType::Blob, &data), data))
        .collect()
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

    let Ok(mut reader) = Reader::new(&pack, LIMITS) else {
        return;
    };
    let bases = bases();
    let mut objects = 0u32;
    let mut asked = 0u32;

    // Every entry is handed on once and every base asked for once, so a read that takes more
    // steps than that is not making progress.
    for _ in 0..=2 * LIMITS.max_objects {
        assert!(reader.charged() <= LIMITS.max_total_bytes);

        match reader.next() {
            Ok(Step::Object(object)) => {
                assert_eq!(object.id, hash(object.kind, &object.data));
                assert!(object.data.len() <= LIMITS.max_object_bytes);
                objects += 1;
            }
            Ok(Step::NeedBase(id)) => {
                let answer = (answers >> (2 * (asked % 4))) & 3;
                let known = bases.iter().find(|(base, _)| *base == id);
                let other = bases.iter().find(|(base, _)| *base != id);

                asked += 1;

                match (answer, known, other) {
                    (1 | 3, Some((_, data)), _) => reader.give_base(ObjectType::Blob, data.clone()),
                    (2, _, Some((_, data))) => reader.give_base(ObjectType::Blob, data.clone()),
                    _ => reader.no_base(),
                }
            }
            Ok(Step::Done(count)) => {
                assert_eq!(objects, count);
                assert_eq!(reader.next(), Ok(Step::Done(count)));

                return;
            }
            Err(error) => {
                assert_eq!(reader.next(), Err(error));

                return;
            }
        }
    }

    panic!(
        "the reader took more steps than a pack of {} entries has",
        LIMITS.max_objects
    );
});
