//! Reading a pack for a store (`pack::Ingest`) on packs the tests build by hand, which need no
//! git: the batches a budget makes, what a whole entry and a delta keep, and an error that stays.
//! The packs git makes are read in `pack_ingest.rs`.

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

use common::{ingest_all, write_pack};
use flate2::Compression;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use grove_format::object::{ObjectType, hash};
use grove_format::pack::{
    Arrival, Content, Entry, Ingest, IngestError, Ingested, Next, ReadError, StoredDelta,
};
use std::collections::BTreeMap;
use std::io::{Read, Write};

/// `z` inflated by flate2 directly, not by the crate.
fn inflated(z: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();

    ZlibDecoder::new(z).read_to_end(&mut out).unwrap();
    out
}

/// A zlib stream of `data` in stored blocks: `data.len() + 11` bytes, whatever `data` is.
fn stored(data: &[u8]) -> Vec<u8> {
    let mut z = ZlibEncoder::new(Vec::new(), Compression::none());

    z.write_all(data).unwrap();
    z.finish().unwrap()
}

#[test]
fn a_budget_makes_the_batches_written_here() {
    // Blobs a, b and c cost 189, 389 and 589: their 100, 200 and 300 bytes of stream, which a
    // blob keeps, and their 89, 189 and 289 inflated, which it does not. The tree costs 98: its
    // 40-byte stream, its 29 bytes inflated, and the copy of them it hands on.
    let blob = |len: usize| vec![b'a' + (len % 26) as u8; len];
    let (a, b, c) = (blob(89), blob(189), blob(289));
    let tree = [&b"100644 a\0"[..], &hash(ObjectType::Blob, &a).0].concat();
    let made = [
        (ObjectType::Blob, &a[..]),
        (ObjectType::Blob, &b[..]),
        (ObjectType::Tree, &tree[..]),
        (ObjectType::Blob, &c[..]),
    ];
    let streams: Vec<Vec<u8>> = made.iter().map(|(_, data)| stored(data)).collect();
    let entries: Vec<Entry<'_>> = made
        .iter()
        .zip(&streams)
        .map(|(&(kind, data), z)| Entry::Whole {
            id: hash(kind, data),
            kind,
            size: data.len(),
            z,
        })
        .collect();
    let pack = write_pack(&entries, false);
    let [a, b, t, c] = made.map(|(kind, data)| hash(kind, data));
    let batches = |budget| ingest_all(&pack, &BTreeMap::new(), budget).unwrap().batches;

    assert_eq!(
        streams.iter().map(Vec::len).collect::<Vec<_>>(),
        [100, 200, 40, 300]
    );
    assert_eq!(
        batches(1),
        [
            (vec![a], Next::More),
            (vec![b], Next::More),
            (vec![t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
    assert_eq!(batches(usize::MAX), [(vec![a, b, t, c], Next::Done(4))]);
    // The costliest object's: a and b fill it; the tree, then c, would go over.
    assert_eq!(
        batches(589),
        [
            (vec![a, b], Next::More),
            (vec![t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
    // Under the costliest: b and the tree come to 487, over it, and c comes alone.
    assert_eq!(
        batches(400),
        [
            (vec![a], Next::More),
            (vec![b], Next::More),
            (vec![t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
    assert_eq!(
        batches(487),
        [
            (vec![a], Next::More),
            (vec![b, t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
}

#[test]
fn a_blob_that_inflates_far_beyond_its_stream_costs_a_batch_its_inflated_size() {
    // 1 MiB of zeros deflates to about 1 KiB: four of them fill no batch of 64 KiB by their
    // streams, but each costs a batch of its own by what it inflates to.
    let zeros = vec![0; 1 << 20];
    let z = grove_format::zlib::deflate(&zeros).unwrap();
    let blob = Entry::Whole {
        id: hash(ObjectType::Blob, &zeros),
        kind: ObjectType::Blob,
        size: zeros.len(),
        z: &z,
    };
    let pack = write_pack(&[blob; 4], false);
    let id = hash(ObjectType::Blob, &zeros);
    let read = ingest_all(&pack, &BTreeMap::new(), 64 << 10).unwrap();

    assert!(4 * z.len() < 64 << 10, "{} bytes of stream", z.len());
    assert_eq!(
        read.batches,
        [
            (vec![id], Next::More),
            (vec![id], Next::More),
            (vec![id], Next::More),
            (vec![id], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
}

#[test]
fn a_delta_that_makes_its_own_base_says_so_and_keeps_its_object_deflated() {
    let base = b"hello".to_vec();
    let id = hash(ObjectType::Blob, &base);
    // Copy all 5 bytes of the base: the same object again.
    let delta = [5, 5, 0x90, 5];
    let (zb, zd) = (stored(&base), stored(&delta));
    let pack = write_pack(
        &[
            Entry::Whole {
                id,
                kind: ObjectType::Blob,
                size: base.len(),
                z: &zb,
            },
            Entry::Delta {
                id,
                base: id,
                size: delta.len(),
                z: &zd,
            },
        ],
        false,
    );
    let read = ingest_all(&pack, &BTreeMap::new(), usize::MAX).unwrap();
    let seen: Vec<_> = read
        .objects
        .iter()
        .map(|o| (o.id, &o.arrival, inflated(&o.z)))
        .collect();

    assert_eq!(
        seen,
        [
            (id, &Arrival::Whole, base.clone()),
            (id, &Arrival::OwnBase, base.clone())
        ]
    );
    assert_eq!(read.objects[0].z, zb);
}

#[test]
fn every_vector_an_object_hands_on_has_a_capacity_of_its_length() {
    let tree = [&b"100644 a\0"[..], &[7; 20]].concat();
    let base = vec![b'a'; 1000];
    let id = hash(ObjectType::Blob, &base);
    let delta = common::append_delta(1000, b"b");
    let (zt, zb, zd) = (stored(&tree), stored(&base), stored(&delta));
    let pack = write_pack(
        &[
            Entry::Whole {
                id: hash(ObjectType::Tree, &tree),
                kind: ObjectType::Tree,
                size: tree.len(),
                z: &zt,
            },
            Entry::Whole {
                id,
                kind: ObjectType::Blob,
                size: base.len(),
                z: &zb,
            },
            Entry::Delta {
                id: hash(ObjectType::Blob, &[&base[..], b"b"].concat()),
                base: id,
                size: delta.len(),
                z: &zd,
            },
        ],
        false,
    );
    let read = ingest_all(&pack, &BTreeMap::new(), usize::MAX).unwrap();
    let spare: Vec<usize> = read
        .objects
        .iter()
        .flat_map(|o| {
            let data = o.content.data().map(|_| match &o.content {
                Content::Commit(d) | Content::Tree(d) | Content::Tag(d) => d.capacity() - d.len(),
                Content::Blob => 0,
            });
            let delta = o.arrival.kept().map(|d| d.z.capacity() - d.z.len());

            [Some(o.z.capacity() - o.z.len()), data, delta]
        })
        .flatten()
        .collect();

    // The tree's body and bytes; the blob's body; the delta's result's body and its delta.
    assert_eq!(spare, [0, 0, 0, 0, 0]);
}

#[test]
fn a_whole_entry_keeps_its_stream_as_the_pack_has_it_and_a_delta_its_own() {
    let base = b"hello".to_vec();
    let id = hash(ObjectType::Blob, &base);
    let made = b"hello, world".to_vec();
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let (zb, zd) = (stored(&base), stored(&delta));
    let pack = write_pack(
        &[
            Entry::Whole {
                id,
                kind: ObjectType::Blob,
                size: base.len(),
                z: &zb,
            },
            Entry::Delta {
                id: hash(ObjectType::Blob, &made),
                base: id,
                size: delta.len(),
                z: &zd,
            },
        ],
        false,
    );
    let read = ingest_all(&pack, &BTreeMap::new(), usize::MAX).unwrap();
    let [whole, from_delta] = &read.objects[..] else {
        panic!("{} objects", read.objects.len());
    };

    assert_eq!(
        whole,
        &Ingested {
            id,
            size: 5,
            z: zb,
            arrival: Arrival::Whole,
            content: Content::Blob,
        }
    );
    assert_eq!(
        (
            from_delta.size,
            &from_delta.arrival,
            inflated(&from_delta.z)
        ),
        (
            12,
            &Arrival::Delta(StoredDelta {
                base: id,
                size: delta.len(),
                z: zd
            }),
            made
        )
    );
}

#[test]
fn after_an_error_every_call_returns_it_again() {
    // A thin pack of one delta on "hello", which nobody has.
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let z = stored(&delta);
    let base = hash(ObjectType::Blob, b"hello");
    let pack = write_pack(
        &[Entry::Delta {
            id: hash(ObjectType::Blob, b"hello, world"),
            base,
            size: delta.len(),
            z: &z,
        }],
        false,
    );
    let mut ingest = Ingest::new(&pack, common::NO_LIMITS);
    let missing = IngestError::Read(ReadError::MissingBase(base));

    assert_eq!(
        ingest.step(usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(base))
    );
    assert_eq!(ingest.no_base(), Ok(()));
    assert_eq!(ingest.step(usize::MAX), Err(missing));
    assert_eq!(ingest.step(usize::MAX), Err(missing));
    assert_eq!(ingest.no_base(), Err(missing));
    assert_eq!(ingest.give_base(ObjectType::Blob, b"hello"), Err(missing));
}

#[test]
fn a_pack_refused_in_the_first_pass_is_the_first_steps_error_and_charges_what_it_read() {
    // A blob of 2 bytes, charged and inflated, then an entry of type 5, which no object has.
    let body = [
        &b"PACK\0\0\0\x02\0\0\0\x02"[..],
        &[0x32],
        &stored(b"x\n"),
        &[0x51],
        &stored(b"y"),
    ]
    .concat();
    let mut ingest = Ingest::new(&common::signed(&body), common::NO_LIMITS);
    let bad = IngestError::Read(ReadError::BadType {
        number: 5,
        offset: 12 + 1 + 13,
    });

    assert_eq!((ingest.pack_len(), ingest.charged()), (0, 2));
    assert_eq!(ingest.step(usize::MAX), Err(bad));
    assert_eq!(ingest.charged(), 2);
}

#[test]
fn after_the_end_a_step_ends_again_and_an_answer_fails_the_read_as_one_nobody_asked_for() {
    let z = stored(b"x");
    let id = hash(ObjectType::Blob, b"x");
    let pack = write_pack(
        &[Entry::Whole {
            id,
            kind: ObjectType::Blob,
            size: 1,
            z: &z,
        }],
        false,
    );
    let mut ingest = Ingest::new(&pack, common::NO_LIMITS);
    let unasked = IngestError::Read(ReadError::UnaskedBase);
    let done = |objects| grove_format::pack::Batch {
        objects,
        next: Next::Done(1),
    };

    assert_eq!(ingest.pack_len(), pack.len());
    assert_eq!(ingest.step(usize::MAX).map(|b| b.objects.len()), Ok(1));
    assert_eq!((ingest.pack_len(), ingest.charged()), (0, 1));
    assert_eq!(ingest.step(usize::MAX), Ok(done(Vec::new())));
    assert_eq!(ingest.no_base(), Err(unasked));
    assert_eq!(ingest.step(usize::MAX), Err(unasked));
    assert_eq!(ingest.give_base(ObjectType::Blob, b"x"), Err(unasked));
}

#[test]
fn a_pack_filled_in_by_the_caller_reads_as_the_same_pack_lent_and_its_base_handed_over_as_one_lent()
{
    // A thin pack: the blob "x\n", then a delta on "hello", which only the caller has.
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let (zx, zd) = (stored(b"x\n"), stored(&delta));
    let base = hash(ObjectType::Blob, b"hello");
    let pack = write_pack(
        &[
            Entry::Whole {
                id: hash(ObjectType::Blob, b"x\n"),
                kind: ObjectType::Blob,
                size: 2,
                z: &zx,
            },
            Entry::Delta {
                id: hash(ObjectType::Blob, b"hello, world"),
                base,
                size: delta.len(),
                z: &zd,
            },
        ],
        false,
    );
    let mut filled = Vec::new();
    let mut ingest = Ingest::new_filled(pack.len(), common::NO_LIMITS, |copy| {
        filled.push(copy.len());
        copy.copy_from_slice(&pack);
    });

    // Filled once, at the pack's length. The first pass charged the blob's 2 bytes, the delta's
    // 12 and its result's 12; the base given then adds its 5.
    assert_eq!(
        (filled, ingest.pack_len(), ingest.charged()),
        (vec![pack.len()], pack.len(), 26)
    );

    let first = ingest.step(usize::MAX).unwrap();

    assert_eq!(first.next, Next::NeedBase(base));
    assert_eq!(
        ingest.give_base_owned(ObjectType::Blob, b"hello".to_vec()),
        Ok(())
    );

    let second = ingest.step(usize::MAX).unwrap();
    let ids = [&first, &second].map(|b| b.objects.iter().map(|o| o.id).collect::<Vec<_>>());

    assert_eq!(
        (ids, second.next, ingest.charged()),
        (
            [
                vec![hash(ObjectType::Blob, b"x\n")],
                vec![hash(ObjectType::Blob, b"hello, world")]
            ],
            Next::Done(2),
            26 + 5,
        )
    );
    assert_eq!(inflated(&second.objects[0].z), b"hello, world");
}

#[test]
fn a_pack_filled_in_by_the_caller_over_its_limit_is_refused_before_it_is_filled() {
    let limits = grove_format::pack::Limits {
        max_pack_bytes: 31,
        ..common::NO_LIMITS
    };
    let mut ingest = Ingest::new_filled(32, limits, |_| panic!("filled a pack over its limit"));

    assert_eq!(
        (ingest.step(usize::MAX), ingest.charged()),
        (
            Err(IngestError::Read(ReadError::PackTooLarge {
                len: 32,
                max: 31
            })),
            0
        )
    );
}

#[test]
fn a_base_handed_over_is_checked_as_one_lent_is_and_the_read_stays_refused() {
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let z = stored(&delta);
    let base = hash(ObjectType::Blob, b"hello");
    let pack = write_pack(
        &[Entry::Delta {
            id: hash(ObjectType::Blob, b"hello, world"),
            base,
            size: delta.len(),
            z: &z,
        }],
        false,
    );
    let wrong = IngestError::Read(ReadError::WrongBase {
        asked: base,
        given: hash(ObjectType::Blob, b"hallo"),
    });
    let mut ingest = Ingest::new(&pack, common::NO_LIMITS);

    assert_eq!(
        ingest.give_base_owned(ObjectType::Blob, b"hello".to_vec()),
        Err(IngestError::Read(ReadError::UnaskedBase))
    );

    let mut ingest = Ingest::new(&pack, common::NO_LIMITS);

    assert_eq!(
        ingest.step(usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(base))
    );
    assert_eq!(
        ingest.give_base_owned(ObjectType::Blob, b"hallo".to_vec()),
        Err(wrong)
    );
    assert_eq!(ingest.step(usize::MAX), Err(wrong));
}
