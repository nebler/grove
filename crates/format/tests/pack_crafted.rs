//! Reads hand-built pack fixtures, including malformed entries git would never write. The tests need no git and also run with a 32-bit `usize`.

// Tests may unwrap, panic, index, add, cast, assert, print and copy: a failure is the test failing. clippy.toml
// allows the first three in test functions only, not in the helpers beside them.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::disallowed_macros,
    clippy::disallowed_methods
)]

mod common;

use common::{
    Entry, NO_LIMITS, Objects, append_delta, blob_chain, lying_pack, read, read_all, signed,
    thin_pack, varint, write_pack,
};
use grove_format::CodedError;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    At, BASE_BYTES, Delta, Encoding, Limits, Object, ReadError, Reader, Step,
};
use grove_format::zlib::deflate;
use std::collections::BTreeMap;

#[test]
fn reads_an_empty_pack_as_no_objects() {
    let mut reader = Reader::new(&[], NO_LIMITS).unwrap();

    assert_eq!(reader.next(&[]), Ok(Step::Done(0)));
}

#[test]
fn refuses_a_header_over_the_per_file_limit_before_inflating_anything() {
    let limits = Limits {
        max_object_bytes: 32 << 20,
        ..NO_LIMITS
    };
    // 4 GB claimed, and a stream of 2 bytes: refused for the claim, not the stream.
    let pack = lying_pack(4_000_000_000, b"hi");

    assert_eq!(
        Reader::new(&pack, limits).err(),
        Some(ReadError::ObjectTooLarge {
            offset: 12,
            size: 4_000_000_000,
            max: 32 << 20
        })
    );
}

#[test]
fn resolves_8000_ref_deltas_in_a_chain_each_right_after_its_base_whatever_their_order() {
    let mut data = b"x".to_vec();
    let mut chain = vec![hash(ObjectType::Blob, &data)];
    let mut zs = vec![deflate(&data).unwrap()];

    for _ in 0..8000 {
        zs.push(deflate(&append_delta(data.len(), b"y")).unwrap());
        data.push(b'y');
        chain.push(hash(ObjectType::Blob, &data));
    }

    let mut entries = vec![Entry::Whole {
        id: chain[0],
        kind: ObjectType::Blob,
        size: 1,
        z: &zs[0],
    }];

    for i in 1..zs.len() {
        // The delta's size is its own, as git's header says.
        let size = append_delta(i, b"y").len();

        entries.push(Entry::Delta {
            id: chain[i],
            base: chain[i - 1],
            size,
            z: &zs[i],
        });
    }

    let in_order = read(&write_pack(&entries, false)).unwrap();

    entries[1..].reverse();
    entries.rotate_left(1);

    let last_first = read(&write_pack(&entries, false)).unwrap();

    assert_eq!(in_order.order, chain);
    assert_eq!(last_first.order, chain);
}

#[test]
fn asks_for_the_base_a_chain_of_deltas_starts_from_and_refuses_it_if_missing() {
    let (a, b, c) = (b"x".to_vec(), b"xy".to_vec(), b"xyy".to_vec());
    let [a_id, b_id, c_id] = [&a, &b, &c].map(|data| hash(ObjectType::Blob, data));
    let (b_delta, c_delta) = (append_delta(1, b"y"), append_delta(2, b"y"));
    let (b_z, c_z) = (deflate(&b_delta).unwrap(), deflate(&c_delta).unwrap());
    // b is a delta of a, which is not in the pack; c is a delta of b.
    let pack = write_pack(
        &[
            Entry::Delta {
                id: b_id,
                base: a_id,
                size: b_delta.len(),
                z: &b_z,
            },
            Entry::Delta {
                id: c_id,
                base: b_id,
                size: c_delta.len(),
                z: &c_z,
            },
        ],
        false,
    );
    let outside = BTreeMap::from([(a_id, (ObjectType::Blob, a))]);
    let read_with_a = read_all(&pack, &outside, NO_LIMITS).unwrap();

    assert_eq!(read_with_a.asked, [a_id]);
    assert_eq!(read_with_a.order, [b_id, c_id]);
    assert_eq!(read(&pack).err(), Some(ReadError::MissingBase(a_id)));
}

#[test]
fn refuses_deltas_of_each_other() {
    let delta = append_delta(1, b"y");
    let z = deflate(&delta).unwrap();
    let (d, e) = (ObjectId([4; 20]), ObjectId([5; 20]));
    let size = delta.len();
    let cycle = [
        Entry::Delta {
            id: d,
            base: e,
            size,
            z: &z,
        },
        Entry::Delta {
            id: e,
            base: d,
            size,
            z: &z,
        },
    ];

    // Neither base is ever made: each is asked for outside, and nobody has them.
    assert_eq!(
        read(&write_pack(&cycle, false)).err(),
        Some(ReadError::MissingBase(e))
    );
}

#[test]
fn refuses_an_ofs_delta_whose_base_is_no_entry() {
    let blob = deflate(b"x").unwrap();
    let delta = append_delta(1, b"y");
    let z = deflate(&delta).unwrap();
    let whole = Entry::Whole {
        id: ObjectId::ZERO,
        kind: ObjectType::Blob,
        size: 1,
        z: &blob,
    };
    let mut body = write_pack(&[whole], true);

    body.truncate(body.len() - 20);
    body[11] = 2;
    // An ofs-delta whose base is 1 byte after the blob's start: inside it, where no entry
    // starts.
    body.extend([0x60 | delta.len() as u8, (body.len() - 13) as u8]);
    body.extend(&z);

    // The delta starts after the header, the blob's 1-byte entry header and its stream.
    assert_eq!(
        read(&signed(&body)).err(),
        Some(ReadError::Unresolved {
            offset: 13 + blob.len(),
            deltas: 1
        })
    );
}

#[test]
fn refuses_delta_bases_over_128_mib_held_at_once() {
    // 5 blobs of 30 MiB, then a delta of each: all 5 wait to be held at once.
    let size = 30 << 20;
    let blob = deflate(&vec![0; size]).unwrap();
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let z = deflate(&delta).unwrap();
    let ids: Vec<ObjectId> = (0..5u8).map(|i| ObjectId([i; 20])).collect();
    let mut entries = Vec::new();

    for &id in &ids {
        entries.push(Entry::Whole {
            id,
            kind: ObjectType::Blob,
            size,
            z: &blob,
        });
    }

    for &id in &ids {
        entries.push(Entry::Delta {
            id: ObjectId([0xff; 20]),
            base: id,
            size: delta.len(),
            z: &z,
        });
    }

    // Written as ofs-deltas: the 5 blobs are the same object, but at 5 offsets.
    let pack = write_pack(&entries, true);

    // The fifth blob is the one too many: each entry is a 4-byte header and the stream.
    let fifth = 12 + 4 * (4 + blob.len());

    assert_eq!(BASE_BYTES, 128 << 20);
    assert_eq!(
        read_all(&pack, &BTreeMap::new(), base_bound(BASE_BYTES)).err(),
        Some(ReadError::BasesTooLarge {
            at: At::Entry(fifth),
            max: BASE_BYTES
        })
    );
}

#[test]
fn asks_once_for_a_base_two_deltas_need_though_the_caller_lacks_it() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1, 1]);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();

    assert_eq!(reader.next(&pack), Ok(Step::NeedBase(blobs[0].0)));
    assert_eq!(reader.no_base(), Ok(()));
    assert_eq!(reader.next(&pack), Err(ReadError::MissingBase(blobs[0].0)));
}

/// A thin pack of three ref-deltas, each making "x" from its own 1 MiB base outside the pack,
/// and those bases. The first pass charges each delta 6 bytes and its result 1: 21 in all.
fn three_deltas_on_1_mib_bases() -> (Vec<u8>, Objects) {
    let size = 1 << 20;
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let z = deflate(&delta).unwrap();
    let bases: Objects = (0..3u8)
        .map(|i| {
            let data = vec![i; size];

            (hash(ObjectType::Blob, &data), (ObjectType::Blob, data))
        })
        .collect();
    let entries: Vec<Entry<'_>> = bases
        .keys()
        .map(|&base| Entry::Delta {
            id: hash(ObjectType::Blob, b"x"),
            base,
            size: delta.len(),
            z: &z,
        })
        .collect();

    (write_pack(&entries, false), bases)
}

#[test]
fn counts_the_bases_the_caller_gives_against_the_same_budget() {
    let (pack, bases) = three_deltas_on_1_mib_bases();
    let limits = |max| Limits {
        max_total_bytes: max,
        ..NO_LIMITS
    };

    // The first base asked for, the first delta's, goes over.
    let first = *bases.keys().next().unwrap();

    assert_eq!(
        read_all(&pack, &bases, limits(21)).err(),
        Some(ReadError::TotalTooLarge {
            at: At::Base(first),
            max: 21
        })
    );
    assert!(read_all(&pack, &bases, limits(21 + 3 * (1 << 20))).is_ok());
    assert_eq!(Reader::new(&pack, NO_LIMITS).unwrap().charged(), 21);
}

/// A blob of `size` copies of `byte`, its zlib stream, and a delta on it that makes "x": the
/// delta's size and its zlib stream.
fn blob_and_delta(size: usize, byte: u8) -> (Vec<u8>, Vec<u8>, (usize, Vec<u8>)) {
    let data = vec![byte; size];
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let (z, delta_z) = (deflate(&data).unwrap(), deflate(&delta).unwrap());

    (data, z, (delta.len(), delta_z))
}

/// The limits with only `max_base_bytes` set.
fn base_bound(max_base_bytes: usize) -> Limits {
    Limits {
        max_base_bytes,
        ..NO_LIMITS
    }
}

#[test]
fn holds_a_base_exactly_at_the_bound_and_refuses_one_byte_more() {
    let (data, z, delta) = blob_and_delta(1000, 0);
    let id = hash(ObjectType::Blob, &data);
    let pack = write_pack(
        &[
            Entry::Whole {
                id,
                kind: ObjectType::Blob,
                size: 1000,
                z: &z,
            },
            Entry::Delta {
                id: ObjectId::ZERO,
                base: id,
                size: delta.0,
                z: &delta.1,
            },
        ],
        true,
    );

    assert!(read_all(&pack, &BTreeMap::new(), base_bound(1000)).is_ok());
    assert_eq!(
        read_all(&pack, &BTreeMap::new(), base_bound(999)).err(),
        Some(ReadError::BasesTooLarge {
            at: At::Entry(12),
            max: 999
        })
    );
}

#[test]
fn holds_and_counts_a_base_once_for_each_way_it_is_named() {
    let (data, z, delta) = blob_and_delta(1000, 0);
    let id = hash(ObjectType::Blob, &data);
    // The writer knows the blob by a made-up id, so the delta on it by that id is an ofs-delta
    // and the one on its real id a ref-delta.
    let made_up = ObjectId([1; 20]);
    let delta_on = |base| Entry::Delta {
        id: ObjectId::ZERO,
        base,
        size: delta.0,
        z: &delta.1,
    };
    let blob = Entry::Whole {
        id: made_up,
        kind: ObjectType::Blob,
        size: 1000,
        z: &z,
    };
    let pack = write_pack(&[blob, delta_on(made_up), delta_on(id)], true);

    assert!(read_all(&pack, &BTreeMap::new(), base_bound(2000)).is_ok());
    assert_eq!(
        read_all(&pack, &BTreeMap::new(), base_bound(1999)).err(),
        Some(ReadError::BasesTooLarge {
            at: At::Entry(12),
            max: 1999
        })
    );
}

#[test]
fn holds_an_entry_the_pack_holds_twice_once_and_releases_it_once() {
    let (x, x_z, delta) = blob_and_delta(1000, 0);
    let (y, y_z, _) = blob_and_delta(1000, 1);
    let [x_id, y_id] = [&x, &y].map(|data| hash(ObjectType::Blob, data));
    let whole = |id, z| Entry::Whole {
        id,
        kind: ObjectType::Blob,
        size: 1000,
        z,
    };
    let delta_on = |base| Entry::Delta {
        id: ObjectId::ZERO,
        base,
        size: delta.0,
        z: &delta.1,
    };
    // Ref-deltas on x's id, after x twice; then y and a delta on it, which fits only if x was
    // released, and released once (twice would wrap the count of bytes held).
    let pack = write_pack(
        &[
            whole(x_id, &x_z),
            whole(x_id, &x_z),
            delta_on(x_id),
            delta_on(x_id),
            whole(y_id, &y_z),
            delta_on(y_id),
        ],
        false,
    );

    assert!(read_all(&pack, &BTreeMap::new(), base_bound(1000)).is_ok());
}

#[test]
fn releases_each_base_after_its_last_delta() {
    // 12 blobs of 30 MiB, each followed by a delta on it: 360 MiB of bases in all, but one at
    // a time.
    let size = 30 << 20;
    let (_, z, delta) = blob_and_delta(size, 0);
    let mut entries = Vec::new();

    for i in 0..12u8 {
        entries.push(Entry::Whole {
            id: ObjectId([i; 20]),
            kind: ObjectType::Blob,
            size,
            z: &z,
        });
        entries.push(Entry::Delta {
            id: ObjectId::ZERO,
            base: ObjectId([i; 20]),
            size: delta.0,
            z: &delta.1,
        });
    }

    assert!(12 * size > BASE_BYTES);
    assert!(
        read_all(
            &write_pack(&entries, true),
            &BTreeMap::new(),
            base_bound(BASE_BYTES)
        )
        .is_ok()
    );
}

#[test]
fn refuses_a_base_that_is_not_the_object_asked_for() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1]);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
    let wrong = (ObjectType::Blob, b"z".to_vec());

    let error = Some(ReadError::WrongBase {
        asked: blobs[0].0,
        given: hash(wrong.0, &wrong.1),
    });

    assert_eq!(reader.next(&pack), Ok(Step::NeedBase(blobs[0].0)));
    // The answer says so at once, and the read stays failed.
    assert_eq!(reader.give_base(wrong.0, &wrong.1).err(), error);
    assert_eq!(reader.next(&pack).err(), error);
}

#[test]
fn a_step_handed_other_bytes_than_the_pack_checked_fails_the_read_and_blames_the_host() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[]);
    let mut shorter = pack.clone();
    let mut resigned = pack.clone();

    shorter.pop();
    *resigned.last_mut().unwrap() ^= 1;

    for other in [&shorter[..], &resigned[..], &[]] {
        let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();

        assert_eq!(reader.next(other), Err(ReadError::OtherPack));
        assert_eq!(reader.next(&pack), Err(ReadError::OtherPack));
    }

    assert_eq!(ReadError::OtherPack.blame(), grove_format::Blame::Host);
}

#[test]
fn returns_the_same_error_after_an_error_and_done_after_done() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1]);
    let mut failed = Reader::new(&pack, NO_LIMITS).unwrap();

    failed.next(&pack).unwrap();
    failed.no_base().unwrap();

    let error = Some(ReadError::MissingBase(blobs[0].0));

    assert_eq!(failed.next(&pack).err(), error);
    assert_eq!(failed.next(&pack).err(), error);
    // An answer after the error gives the error too.
    assert_eq!(failed.no_base().err(), error);

    let mut done = Reader::new(&[], NO_LIMITS).unwrap();

    assert_eq!(done.next(&[]), Ok(Step::Done(0)));
    assert_eq!(done.next(&[]), Ok(Step::Done(0)));
}

#[test]
fn refuses_an_answer_when_no_base_was_asked_for() {
    for answer in [
        |r: &mut Reader| r.give_base(ObjectType::Blob, b"x"),
        |r: &mut Reader| r.no_base(),
    ] {
        let mut reader = Reader::new(&[], NO_LIMITS).unwrap();

        assert_eq!(answer(&mut reader), Err(ReadError::UnaskedBase));
        assert_eq!(reader.next(&[]), Err(ReadError::UnaskedBase));
    }
}

#[test]
fn hands_on_each_object_with_how_it_arrived_and_a_delta_that_makes_its_base_with_nothing() {
    // `printf x | git hash-object --stdin`, and the same of "xy".
    let x = ObjectId::from_hex(b"c1b0730e0133447badcfd47fd144e254807b06e1").unwrap();
    let xy = ObjectId::from_hex(b"a08fd8b55a60a839ea1f498332a5db899a07dc99").unwrap();
    let blob_z = deflate(b"x").unwrap();
    let to_xy = append_delta(1, b"y");
    // A copy of the base's one byte: the result is the base again.
    let to_x = [1, 1, 0x90, 1];
    let (to_xy_z, to_x_z) = (deflate(&to_xy).unwrap(), deflate(&to_x).unwrap());
    let delta = |id, delta: &[u8], z| Entry::Delta {
        id,
        base: x,
        size: delta.len(),
        z,
    };
    let blob = Entry::Whole {
        id: x,
        kind: ObjectType::Blob,
        size: 1,
        z: &blob_z,
    };
    let pack = write_pack(
        &[blob, delta(xy, &to_xy, &to_xy_z), delta(x, &to_x, &to_x_z)],
        true,
    );
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
    let steps: Vec<_> = (0..4).map(|_| reader.next(&pack).unwrap()).collect();
    // Where each stream is: after the 12-byte header, the blob's 1-byte entry header; after
    // the blob's stream, each delta's 1-byte header and its 1-byte distance back.
    let blob_at = 13..13 + blob_z.len();
    let to_xy_at = blob_at.end + 2..blob_at.end + 2 + to_xy_z.len();
    let object = |id, data: &[u8], encoding| {
        Step::Object(Object {
            id,
            kind: ObjectType::Blob,
            data: data.to_vec(),
            encoding,
        })
    };

    assert_eq!(
        steps,
        [
            object(x, b"x", Some(Encoding::Whole(blob_at.clone()))),
            object(
                xy,
                b"xy",
                Some(Encoding::Delta(Delta {
                    base: x,
                    size: to_xy.len(),
                    z: to_xy_at.clone(),
                })),
            ),
            object(x, b"x", None),
            Step::Done(3),
        ]
    );
    // The ranges are of the pack's own bytes: the streams as they were written.
    assert_eq!(pack[blob_at], blob_z);
    assert_eq!(pack[to_xy_at], to_xy_z);
}

/// A pack of the blob "x" and `deltas` ref-deltas on it, each claiming a result of 2^55
/// bytes; and where the first delta starts, and how long each is.
#[cfg(target_pointer_width = "64")]
fn deltas_claiming_2_to_the_55(deltas: usize) -> (Vec<u8>, usize, usize) {
    let blob = deflate(b"x").unwrap();
    let delta = [&[1][..], &varint(1 << 55), &[1, b'y']].concat();
    let delta_z = deflate(&delta).unwrap();
    let id = hash(ObjectType::Blob, b"x");
    let mut entries = vec![Entry::Whole {
        id,
        kind: ObjectType::Blob,
        size: 1,
        z: &blob,
    }];

    entries.extend((0..deltas).map(|_| Entry::Delta {
        id: ObjectId::ZERO,
        base: id,
        size: delta.len(),
        z: &delta_z,
    }));

    // After the pack's header, the blob's 1-byte header and its stream; each delta a 1-byte
    // header, its base's 20 bytes and its stream.
    (
        write_pack(&entries, false),
        13 + blob.len(),
        21 + delta_z.len(),
    )
}

// On 32 bits no `usize` holds 2^55, so each claim is refused as over the per-file limit
// before the count or an allocation is reached.
#[cfg(target_pointer_width = "64")]
#[test]
fn reads_a_hostile_pack_under_every_limit_at_its_most_to_an_error_not_a_panic() {
    // 600 claims of 2^55 come to more than a u64 holds: the count is checked, not wrapped. The
    // 512th makes 2^64.
    let (pack, first, each) = deltas_claiming_2_to_the_55(600);

    assert_eq!(
        Reader::new(&pack, NO_LIMITS).err(),
        Some(ReadError::TotalTooLarge {
            at: At::Entry(first + 511 * each),
            max: u64::MAX
        })
    );

    // Three pass the first pass; then no allocator holds what the first one makes. That is the
    // host's memory, not a malformed pack: the error is the reader's own, not a delta's.
    let (pack, first, _) = deltas_claiming_2_to_the_55(3);

    assert_eq!(
        read(&pack).err(),
        Some(ReadError::OutOfMemory {
            size: 1 << 55,
            at: Some(At::Entry(first))
        })
    );
}

#[test]
fn accepts_a_pack_exactly_at_each_limit_and_refuses_it_one_over() {
    let blobs = blob_chain(2);
    let (blob, delta) = (deflate(b"x").unwrap(), append_delta(1, b"y"));
    let delta_z = deflate(&delta).unwrap();
    let pack = write_pack(
        &[
            Entry::Whole {
                id: blobs[0].0,
                kind: ObjectType::Blob,
                size: 1,
                z: &blob,
            },
            Entry::Delta {
                id: blobs[1].0,
                base: blobs[0].0,
                size: delta.len(),
                z: &delta_z,
            },
        ],
        true,
    );
    // What the read costs: the blob's 1 byte; the delta's 7 (base size 1, result size 2, a copy
    // of 3 bytes, an insert of 1 and its "y"); and the 2 bytes the delta makes.
    assert_eq!(delta.len(), 7);
    let at = Limits {
        max_pack_bytes: pack.len(),
        max_objects: 2,
        max_object_bytes: delta.len(),
        max_total_bytes: 1 + 7 + 2,
        max_base_bytes: 1,
    };
    let over = [
        Limits {
            max_pack_bytes: pack.len() - 1,
            ..at
        },
        Limits {
            max_objects: 1,
            ..at
        },
        Limits {
            max_object_bytes: delta.len() - 1,
            ..at
        },
        Limits {
            max_total_bytes: at.max_total_bytes - 1,
            ..at
        },
        Limits {
            max_base_bytes: 0,
            ..at
        },
    ];

    assert!(read_all(&pack, &BTreeMap::new(), at).is_ok());

    for limits in over {
        let error = read_all(&pack, &BTreeMap::new(), limits).err();

        assert!(
            error.as_ref().is_some_and(ReadError::is_limit),
            "{limits:?}: {error:?}"
        );
    }
}

#[test]
fn writes_a_delta_on_an_earlier_base_as_ofs_or_ref_and_reads_it_back_as_written() {
    let blobs = blob_chain(3);
    let blob_z = deflate(&blobs[0].1).unwrap();
    let deltas = [append_delta(1, b"y"), append_delta(2, b"y")];
    let zs = deltas.each_ref().map(|d| deflate(d).unwrap());
    let mut entries = vec![Entry::Whole {
        id: blobs[0].0,
        kind: ObjectType::Blob,
        size: 1,
        z: &blob_z,
    }];

    for i in 0..2 {
        entries.push(Entry::Delta {
            id: blobs[i + 1].0,
            base: blobs[i].0,
            size: deltas[i].len(),
            z: &zs[i],
        });
    }

    // The second entry's header: after the pack's 12 bytes, the blob's 1 and its stream.
    for (ofs, entry_type) in [(true, 6), (false, 7)] {
        let pack = write_pack(&entries, ofs);
        let read = read_all(&pack, &BTreeMap::new(), NO_LIMITS).unwrap();

        assert_eq!((pack[13 + blob_z.len()] >> 4) & 7, entry_type, "ofs {ofs}");
        assert_eq!(read.order, blobs.iter().map(|b| b.0).collect::<Vec<_>>());

        for (i, (id, data)) in blobs.iter().enumerate() {
            let o = &read.objects[id];
            let delta = (i > 0).then(|| (blobs[i - 1].0, deltas[i - 1].len(), &zs[i - 1][..]));

            assert_eq!((&o.data, o.delta()), (data, delta), "ofs {ofs}, blob {i}");
        }
    }
}

#[test]
fn a_caller_stores_each_object_and_answers_a_thin_packs_base_from_its_store() {
    use grove_format::object::{ObjectType, hash};
    use grove_format::pack::{BASE_BYTES, Limits, Reader, Step};
    use sha1::{Digest, Sha1};
    use std::collections::BTreeMap;

    let hello = hash(ObjectType::Blob, b"hello");
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let mut pack = b"PACK\0\0\0\x02\0\0\0\x01\x7c".to_vec();

    pack.extend(hello.0);
    pack.extend(grove_format::zlib::deflate(&delta).unwrap());
    pack.extend(Sha1::digest(&pack));

    let limits = Limits {
        max_pack_bytes: 1 << 30,
        max_object_bytes: 32 << 20,
        max_objects: 100_000,
        max_total_bytes: 1 << 30,
        max_base_bytes: BASE_BYTES,
    };
    let mut store = BTreeMap::from([(hello, (ObjectType::Blob, b"hello".to_vec()))]);
    let mut reader = Reader::new(&pack, limits).unwrap();

    loop {
        match reader.next(&pack).unwrap() {
            Step::Object(object) => {
                store.insert(object.id, (object.kind, object.data));
            }
            Step::NeedBase(id) => match store.get(&id) {
                Some((kind, data)) => reader.give_base(*kind, data).unwrap(),
                None => reader.no_base().unwrap(),
            },
            Step::Done(_) => break,
        }
    }

    let id = hash(ObjectType::Blob, b"hello, world");

    assert_eq!(
        store.get(&id),
        Some(&(ObjectType::Blob, b"hello, world".to_vec()))
    );
}
