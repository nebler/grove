//! Feeds the pack reader a pack and the caller's answers, both chosen by the fuzzer, and checks
//! what must hold whatever they are.
//!
//! An input is two bytes and then the pack. The first byte's bits:
//!
//! - bit 0: write the right checksum at the pack's end, so a pack the fuzzer has changed gets
//!   past the checksum and into the reader;
//! - bits 1-2: the type an answer gives its base as: blob, commit, tree or tag;
//! - bit 3: after the first object, answer a question nobody asked (bit 4: with a base, or with
//!   "there is none"); the read must then fail.
//!
//! The second byte holds four answers of two bits each, used in turn when the reader asks for a
//! base: 0 says there is none, 1 and 3 give the base if this file knows it, 2 gives another
//! object.
//!
//! This file may panic: a panic here is the fuzzer's finding. The reader may not.
#![no_main]

use grove_format::delta;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{Encoding, Limits, Reader, Step};
use grove_format::zlib;
use libfuzzer_sys::fuzz_target;
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;

/// Small limits, so the fuzzer reaches them: a pack of 12 KiB is under the 16 KiB fuzz.sh lets
/// an input take, and over the largest of the seed corpus.
const LIMITS: Limits = Limits {
    max_pack_bytes: 12 << 10,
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
    let given_as = [
        ObjectType::Blob,
        ObjectType::Commit,
        ObjectType::Tree,
        ObjectType::Tag,
    ][usize::from((flags >> 1) & 3)];
    let unasked = flags & 8 != 0;
    let bases = bases();
    // Every object handed on, and every base given: what a delta's encoding may name.
    let mut known: BTreeMap<ObjectId, Vec<u8>> = BTreeMap::new();
    let mut objects = 0u32;
    let mut asked = 0u32;

    // Every entry is handed on once and every base asked for once, so a read that takes more
    // steps than that is not making progress.
    for _ in 0..=2 * LIMITS.max_objects {
        assert!(reader.charged() <= LIMITS.max_total_bytes);

        match reader.next(&pack) {
            Ok(Step::Object(object)) => {
                assert_eq!(object.id, hash(object.kind, &object.data));
                assert!(object.data.len() <= LIMITS.max_object_bytes);
                check_encoding(&pack, &object.data, object.encoding.as_ref(), &known);
                known.insert(object.id, object.data);
                objects += 1;

                if unasked && objects == 1 {
                    let answered = if flags & 16 != 0 {
                        reader.give_base(given_as, b"x")
                    } else {
                        reader.no_base()
                    };

                    assert!(answered.is_err(), "an answer nobody asked for was taken");
                    assert_eq!(reader.next(&pack).err(), answered.err());

                    return;
                }
            }
            Ok(Step::NeedBase(id)) => {
                let answer = (answers >> (2 * (asked % 4))) & 3;
                let known_base = bases.iter().find(|(base, _)| *base == id);
                let other = bases.iter().find(|(base, _)| *base != id);

                asked += 1;

                let given = match (answer, known_base, other) {
                    (1 | 3, Some(base), _) => Some(base),
                    (2, _, Some(base)) => Some(base),
                    _ => None,
                };

                let answered = match given {
                    Some((base_id, data)) => {
                        // Kept under its id only if the type makes that id.
                        if hash(given_as, data) == *base_id {
                            known.insert(*base_id, data.clone());
                        }

                        reader.give_base(given_as, data)
                    }
                    None => reader.no_base(),
                };

                // A failed answer fails the read: the next step says so again.
                if let Err(error) = answered {
                    assert_eq!(reader.next(&pack), Err(error));

                    return;
                }
            }
            Ok(Step::Done(count)) => {
                assert_eq!(objects, count);
                assert_eq!(reader.next(&pack), Ok(Step::Done(count)));

                return;
            }
            Err(error) => {
                assert_eq!(reader.next(&pack), Err(error));

                return;
            }
        }
    }

    panic!(
        "the reader took more steps than a pack of {} entries has",
        LIMITS.max_objects
    );
});

/// What a store keeps and sends again must make the object: a whole object's stream inflates to
/// its data, and a delta's stream inflates to a delta that makes its data from the base it names.
fn check_encoding(
    pack: &[u8],
    data: &[u8],
    encoding: Option<&Encoding>,
    known: &BTreeMap<ObjectId, Vec<u8>>,
) {
    match encoding {
        None => {}
        Some(Encoding::Whole(z)) => {
            let inflated = zlib::inflate(&pack[z.clone()], data.len()).unwrap();

            assert_eq!(inflated.data, data);
            assert_eq!(inflated.used, z.len(), "the range is not the whole stream");
        }
        Some(Encoding::Delta(d)) => {
            let inflated = zlib::inflate(&pack[d.z.clone()], d.size).unwrap();
            let base = known
                .get(&d.base)
                .unwrap_or_else(|| panic!("a delta on {}, which was never seen", d.base));

            assert_eq!(
                inflated.used,
                d.z.len(),
                "the range is not the whole stream"
            );
            assert_eq!(
                delta::apply(base, &inflated.data, LIMITS.max_object_bytes).unwrap(),
                data
            );
        }
    }
}
