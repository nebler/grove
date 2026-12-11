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
    stream_all, thin_pack, varint, write_pack,
};
use grove_format::CodedError;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    At, Batch, Content, DeltaBase, IngestError, Ingested, Limits, Next, ReadError, Stream,
};
use grove_format::zlib::deflate;
use std::collections::BTreeMap;

const BASE_BYTES: usize = 16 << 20;

#[test]
fn reads_an_empty_pack_as_no_objects() {
    let mut stream = Stream::new(NO_LIMITS);

    assert_eq!(
        stream.finish(usize::MAX),
        Ok(Batch {
            objects: Vec::new(),
            used: 0,
            next: Next::Done(0)
        })
    );
}

#[test]
fn refuses_a_header_over_the_per_file_limit_before_inflating_anything() {
    let limits = Limits {
        max_object_bytes: 32 << 20,
        ..NO_LIMITS
    };
    let pack = lying_pack(4_000_000_000, b"hi");

    assert_eq!(
        read_all(&pack, &BTreeMap::new(), limits).err(),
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
    body.extend([0x60 | delta.len() as u8, (body.len() - 13) as u8]);
    body.extend(&z);

    assert_eq!(
        read(&signed(&body)).err(),
        Some(ReadError::Unresolved {
            offset: 13 + blob.len(),
            deltas: 1
        })
    );
}

#[test]
fn reads_back_the_bases_its_cache_let_go_and_never_holds_more_than_its_budget() {
    let size = 50_000;
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let z = deflate(&delta).unwrap();
    let blobs: Vec<Vec<u8>> = (0..5u8).map(|i| deflate(&vec![i; size]).unwrap()).collect();
    let ids: Vec<ObjectId> = (0..5u8).map(|i| ObjectId([i; 20])).collect();
    let mut entries = Vec::new();

    for (id, blob) in ids.iter().zip(&blobs) {
        entries.push(Entry::Whole {
            id: *id,
            kind: ObjectType::Blob,
            size,
            z: blob,
        });
    }

    for (i, &id) in ids.iter().enumerate() {
        entries.push(Entry::Delta {
            id: ObjectId([0x10 + i as u8; 20]),
            base: id,
            size: delta.len(),
            z: &z,
        });
    }

    let pack = write_pack(&entries, true);
    let budget = 5 * (size + 128) / 2;
    let limits = Limits {
        max_base_bytes: budget,
        ..NO_LIMITS
    };

    for piece in [1, 4096, usize::MAX] {
        let read = stream_all(&pack, &BTreeMap::new(), limits, usize::MAX, piece);

        assert!(
            matches!(read, Err(IngestError::Duplicate(_))),
            "five deltas that make the same blob"
        );
    }

    let unique: Vec<Vec<u8>> = (0..5u8)
        .map(|i| [&varint(size as u64)[..], &varint(1), &[1, b'a' + i]].concat())
        .collect();
    let unique_z: Vec<Vec<u8>> = unique.iter().map(|d| deflate(d).unwrap()).collect();

    for (i, entry) in entries.iter_mut().skip(5).enumerate() {
        if let Entry::Delta { z, size, .. } = entry {
            *z = &unique_z[i];
            *size = unique[i].len();
        }
    }

    let pack = write_pack(&entries, true);

    for piece in [1, 4096, usize::MAX] {
        let read = stream_all(&pack, &BTreeMap::new(), limits, usize::MAX, piece).unwrap();

        assert_eq!(read.objects.len(), 10, "pieces of {piece}");
        assert_eq!(read.counts.rereads, 5 * 2, "pieces of {piece}");
        assert!(read.counts.peak_base_bytes <= budget, "pieces of {piece}");
    }
}

#[test]
fn asks_once_for_a_base_two_deltas_need_though_the_caller_lacks_it() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1, 1]);
    let mut stream = Stream::new(NO_LIMITS);

    assert_eq!(
        stream.feed(&pack, usize::MAX).map(|b| b.next),
        Ok(Next::More)
    );
    assert_eq!(
        stream.finish(usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(blobs[0].0))
    );
    assert_eq!(stream.no_base(), Ok(()));
    assert_eq!(
        stream.finish(usize::MAX),
        Err(IngestError::Read(ReadError::MissingBase(blobs[0].0)))
    );
}

fn three_deltas_on_1_mib_bases() -> (Vec<u8>, Objects, usize) {
    let size = 1 << 20;
    let deltas: Vec<Vec<u8>> = (0..3u8)
        .map(|i| [&varint(size as u64)[..], &varint(1), &[1, b'a' + i]].concat())
        .collect();
    let zs: Vec<Vec<u8>> = deltas.iter().map(|d| deflate(d).unwrap()).collect();
    let bases: Objects = (0..3u8)
        .map(|i| {
            let data = vec![i; size];

            (hash(ObjectType::Blob, &data), (ObjectType::Blob, data))
        })
        .collect();
    let entries: Vec<Entry<'_>> = bases
        .keys()
        .zip(deltas.iter().zip(&zs))
        .map(|(&base, (delta, z))| Entry::Delta {
            id: hash(ObjectType::Blob, &delta[delta.len() - 1..]),
            base,
            size: delta.len(),
            z,
        })
        .collect();

    (
        write_pack(&entries, false),
        bases,
        zs.iter().map(Vec::len).sum(),
    )
}

#[test]
fn counts_the_bases_the_caller_gives_and_each_read_back_against_the_same_budget() {
    let (pack, bases, zs) = three_deltas_on_1_mib_bases();
    let limits = |max| Limits {
        max_total_bytes: max,
        ..NO_LIMITS
    };
    let first = *bases.keys().next().unwrap();
    let instructions = 3 * 6;
    let given = 3 << 20;
    let read_back = 3 * 6 + zs as u64;
    let made = 3;

    assert_eq!(
        read_all(&pack, &bases, limits(instructions)).err(),
        Some(ReadError::TotalTooLarge {
            at: At::Base(first),
            max: instructions
        })
    );

    let all = instructions + given + read_back + made;

    assert!(read_all(&pack, &bases, limits(all)).is_ok());
    assert!(read_all(&pack, &bases, limits(all - 1)).is_err());

    let mut stream = Stream::new(NO_LIMITS);

    stream.feed(&pack, usize::MAX).unwrap();
    assert_eq!(stream.counts().charged, instructions);
}

fn blob_and_delta(size: usize, byte: u8) -> (Vec<u8>, Vec<u8>, (usize, Vec<u8>)) {
    let data = vec![byte; size];
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let (z, delta_z) = (deflate(&data).unwrap(), deflate(&delta).unwrap());

    (data, z, (delta.len(), delta_z))
}

fn base_bound(max_base_bytes: usize) -> Limits {
    Limits {
        max_base_bytes,
        ..NO_LIMITS
    }
}

#[test]
fn keeps_a_base_of_up_to_half_its_budget_and_reads_back_one_a_byte_larger() {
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
    let rereads = |max_base_bytes| {
        stream_all(
            &pack,
            &BTreeMap::new(),
            base_bound(max_base_bytes),
            usize::MAX,
            usize::MAX,
        )
        .unwrap()
        .counts
        .rereads
    };

    assert_eq!(rereads(2 * (1000 + 128)), 0);
    assert_eq!(rereads(2 * (1000 + 128) - 1), 2);
    assert_eq!(rereads(0), 2);
}

#[test]
fn reads_twelve_deltas_on_30_mib_blobs_past_its_cache_by_reading_each_base_back() {
    let size = 30 << 20;
    let (_, z, delta) = blob_and_delta(size, 0);
    let mut entries = Vec::new();
    let deltas: Vec<Vec<u8>> = (0..12u8)
        .map(|i| [&varint(size as u64)[..], &varint(1), &[1, b'a' + i]].concat())
        .collect();
    let zs: Vec<Vec<u8>> = deltas.iter().map(|d| deflate(d).unwrap()).collect();

    assert_eq!(delta.0, deltas[0].len());

    for i in 0..12u8 {
        let blob = Entry::Whole {
            id: ObjectId([i; 20]),
            kind: ObjectType::Blob,
            size,
            z: &z,
        };

        entries.push(blob);
        entries.push(Entry::Delta {
            id: ObjectId::ZERO,
            base: ObjectId([i; 20]),
            size: deltas[usize::from(i)].len(),
            z: &zs[usize::from(i)],
        });
    }

    let read = stream_all(
        &write_pack(&entries, true),
        &BTreeMap::new(),
        base_bound(BASE_BYTES),
        usize::MAX,
        1 << 20,
    );

    assert!(12 * size > BASE_BYTES);
    assert!(
        matches!(read, Err(IngestError::Duplicate(_))),
        "the twelve blobs are one"
    );
}

#[test]
fn refuses_a_base_that_is_not_the_object_asked_for() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1]);
    let mut stream = Stream::new(NO_LIMITS);
    let wrong = (ObjectType::Blob, b"z".to_vec());
    let error = IngestError::Read(ReadError::WrongBase {
        asked: blobs[0].0,
        given: hash(wrong.0, &wrong.1),
    });

    stream.feed(&pack, usize::MAX).unwrap();
    assert_eq!(
        stream.finish(usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(blobs[0].0))
    );
    assert_eq!(stream.give_base(wrong.0, &wrong.1), Err(error));
    assert_eq!(stream.finish(usize::MAX).map(|b| b.next), Err(error));
}

fn a_delta_read_back_at_once() -> (Vec<u8>, usize, usize) {
    let blob = deflate(b"x").unwrap();
    let delta = append_delta(1, b"y");
    let delta_z = deflate(&delta).unwrap();
    let pack = write_pack(
        &[
            Entry::Whole {
                id: hash(ObjectType::Blob, b"x"),
                kind: ObjectType::Blob,
                size: 1,
                z: &blob,
            },
            Entry::Delta {
                id: hash(ObjectType::Blob, b"xy"),
                base: hash(ObjectType::Blob, b"x"),
                size: delta.len(),
                z: &delta_z,
            },
        ],
        true,
    );

    (pack, 13, blob.len())
}

#[test]
fn a_read_back_given_other_bytes_than_the_pack_gave_fails_the_read_and_blames_the_host() {
    let (pack, at, len) = a_delta_read_back_at_once();
    let asked = Next::Read { at, len };

    for (answer, error) in [
        (pack[at..at + len - 1].to_vec(), ReadError::UnaskedRead),
        (
            [&pack[at..at + len - 1], &[pack[at + len - 1] ^ 1]].concat(),
            ReadError::ReadBackChanged { offset: 12 },
        ),
    ] {
        let mut stream = Stream::new(base_bound(0));

        assert_eq!(stream.feed(&pack, usize::MAX).map(|b| b.next), Ok(asked));
        assert_eq!(stream.read(&answer), Err(IngestError::Read(error)));
        assert_eq!(stream.feed(&[], usize::MAX), Err(IngestError::Read(error)));
        assert_eq!(error.blame(), grove_format::Blame::Host);
    }
}

#[test]
fn returns_the_same_error_after_an_error_and_done_after_done() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1]);
    let mut failed = Stream::new(NO_LIMITS);

    failed.feed(&pack, usize::MAX).unwrap();
    failed.finish(usize::MAX).unwrap();
    failed.no_base().unwrap();

    let error = IngestError::Read(ReadError::MissingBase(blobs[0].0));

    assert_eq!(failed.finish(usize::MAX).map(|b| b.next), Err(error));
    assert_eq!(failed.feed(&pack, usize::MAX).map(|b| b.next), Err(error));
    assert_eq!(failed.no_base(), Err(error));

    let mut done = Stream::new(NO_LIMITS);

    assert_eq!(done.finish(usize::MAX).map(|b| b.next), Ok(Next::Done(0)));
    assert_eq!(done.finish(usize::MAX).map(|b| b.next), Ok(Next::Done(0)));
}

#[test]
fn refuses_an_answer_nothing_asked_for_and_a_call_out_of_turn() {
    let unasked_base = IngestError::Read(ReadError::UnaskedBase);
    type Answer = fn(&mut Stream) -> Result<(), IngestError>;

    let answers: [(Answer, IngestError); 3] = [
        (|s| s.give_base(ObjectType::Blob, b"x"), unasked_base),
        (|s| s.no_base(), unasked_base),
        (|s| s.read(b"x"), IngestError::Read(ReadError::UnaskedRead)),
    ];

    for (answer, error) in answers {
        let mut stream = Stream::new(NO_LIMITS);

        assert_eq!(answer(&mut stream), Err(error));
        assert_eq!(stream.finish(usize::MAX).map(|b| b.next), Err(error));
    }

    let (pack, _, _) = a_delta_read_back_at_once();
    let mut stream = Stream::new(base_bound(0));
    let out_of_turn = Err(IngestError::Read(ReadError::OutOfTurn));

    stream.feed(&pack, usize::MAX).unwrap();
    assert_eq!(stream.feed(&[], usize::MAX).map(|b| b.next), out_of_turn);
}

#[test]
fn hands_on_each_object_with_its_entry_and_base_and_refuses_a_delta_that_makes_one_again() {
    let x = ObjectId::from_hex(b"c1b0730e0133447badcfd47fd144e254807b06e1").unwrap();
    let xy = ObjectId::from_hex(b"a08fd8b55a60a839ea1f498332a5db899a07dc99").unwrap();
    let blob_z = deflate(b"x").unwrap();
    let to_xy = append_delta(1, b"y");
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
    let two = write_pack(&[blob, delta(xy, &to_xy, &to_xy_z)], true);
    let three = write_pack(
        &[blob, delta(xy, &to_xy, &to_xy_z), delta(x, &to_x, &to_x_z)],
        true,
    );
    let blob_at = 12..13 + blob_z.len();
    let to_xy_at = blob_at.end..blob_at.end + 2 + to_xy_z.len();
    let ingested = |id, size, entry, base| Ingested {
        id,
        size,
        entry,
        base,
        content: Content::Blob,
    };

    assert_eq!(
        stream_all(&two, &BTreeMap::new(), NO_LIMITS, usize::MAX, usize::MAX)
            .unwrap()
            .objects,
        [
            ingested(x, 1, blob_at.clone(), None),
            ingested(xy, 2, to_xy_at, Some(DeltaBase::At(12))),
        ]
    );
    assert_eq!(
        stream_all(&three, &BTreeMap::new(), NO_LIMITS, usize::MAX, usize::MAX).err(),
        Some(IngestError::Duplicate(x))
    );
}

#[test]
fn names_the_base_of_a_ref_delta_that_comes_before_it_by_where_the_base_starts() {
    let x = ObjectId::from_hex(b"c1b0730e0133447badcfd47fd144e254807b06e1").unwrap();
    let xy = ObjectId::from_hex(b"a08fd8b55a60a839ea1f498332a5db899a07dc99").unwrap();
    let blob_z = deflate(b"x").unwrap();
    let to_xy = append_delta(1, b"y");
    let to_xy_z = deflate(&to_xy).unwrap();
    let pack = write_pack(
        &[
            Entry::Delta {
                id: xy,
                base: x,
                size: to_xy.len(),
                z: &to_xy_z,
            },
            Entry::Whole {
                id: x,
                kind: ObjectType::Blob,
                size: 1,
                z: &blob_z,
            },
        ],
        false,
    );
    let to_xy_at = 12..12 + 21 + to_xy_z.len();
    let blob_at = to_xy_at.end..to_xy_at.end + 1 + blob_z.len();
    let ingested = |id, size, entry, base| Ingested {
        id,
        size,
        entry,
        base,
        content: Content::Blob,
    };

    assert_eq!(
        stream_all(&pack, &BTreeMap::new(), NO_LIMITS, usize::MAX, usize::MAX)
            .unwrap()
            .objects,
        [
            ingested(x, 1, blob_at.clone(), None),
            ingested(xy, 2, to_xy_at, Some(DeltaBase::At(blob_at.start))),
        ]
    );
}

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

    (
        write_pack(&entries, false),
        13 + blob.len(),
        21 + delta_z.len(),
    )
}

#[cfg(target_pointer_width = "64")]
#[test]
fn reads_a_hostile_pack_under_every_limit_at_its_most_to_an_error_not_a_panic() {
    let (pack, first, _) = deltas_claiming_2_to_the_55(600);
    let limits = Limits {
        max_total_bytes: 1 << 54,
        ..NO_LIMITS
    };

    assert_eq!(
        read_all(&pack, &BTreeMap::new(), limits).err(),
        Some(ReadError::TotalTooLarge {
            at: At::Entry(first),
            max: 1 << 54
        })
    );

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
    assert_eq!(delta.len(), 7);
    let at = Limits {
        max_pack_bytes: pack.len(),
        max_objects: 2,
        max_object_bytes: delta.len(),
        max_total_bytes: 1 + 7 + 2,
        max_base_bytes: 2 * (2 + 128),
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
fn a_caller_feeds_the_pack_as_it_comes_and_answers_from_what_it_stored() {
    use grove_format::object::{ObjectType, hash};
    use grove_format::pack::{Limits, Next, Stream};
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
    let published = BTreeMap::from([(hello, (ObjectType::Blob, b"hello".to_vec()))]);
    let mut stored = Vec::new();
    let mut handed_on = Vec::new();
    let mut stream = Stream::new(limits);
    let answer = |stream: &mut Stream, stored: &[u8], next| match next {
        Next::Read { at, len } => stream.read(&stored[at..at + len]).unwrap(),
        Next::NeedBase(id) => match published.get(&id) {
            Some((kind, data)) => stream.give_base(*kind, data).unwrap(),
            None => stream.no_base().unwrap(),
        },
        Next::More | Next::Done(_) => {}
    };

    for piece in pack.chunks(10) {
        let mut rest = piece;

        while !rest.is_empty() {
            let batch = stream.feed(rest, 8 << 20).unwrap();

            stored.extend_from_slice(&rest[..batch.used]);
            rest = &rest[batch.used..];
            handed_on.extend(batch.objects.into_iter().map(|o| (o.id, o.base)));
            answer(&mut stream, &stored, batch.next);
        }
    }

    loop {
        let batch = stream.finish(8 << 20).unwrap();

        handed_on.extend(batch.objects.into_iter().map(|o| (o.id, o.base)));

        if let Next::Done(_) = batch.next {
            break;
        }

        answer(&mut stream, &stored, batch.next);
    }

    assert_eq!(stored, pack);
    assert_eq!(
        handed_on,
        [(
            hash(ObjectType::Blob, b"hello, world"),
            Some(grove_format::pack::DeltaBase::Id(hello))
        )]
    );
}
