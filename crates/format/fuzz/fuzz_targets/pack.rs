#![no_main]

use grove_format::delta;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{Encoding, Limits, Reader, Step};
use grove_format::zlib;
use libfuzzer_sys::fuzz_target;
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;

const LIMITS: Limits = Limits {
    max_pack_bytes: 12 << 10,
    max_object_bytes: 64 << 10,
    max_objects: 64,
    max_total_bytes: 1 << 20,
    max_base_bytes: 256 << 10,
};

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
    let mut known: BTreeMap<ObjectId, Vec<u8>> = BTreeMap::new();
    let mut objects = 0u32;
    let mut asked = 0u32;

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
                        if hash(given_as, data) == *base_id {
                            known.insert(*base_id, data.clone());
                        }

                        reader.give_base(given_as, data)
                    }
                    None => reader.no_base(),
                };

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
