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

use common::{Entry, ingest_all, write_pack};
use flate2::Compression;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    Arrival, At, Batch, Content, Ingest, IngestError, Ingested, Limits, Next, ReadError,
    StoredDelta,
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
fn each_budget_makes_the_batches_the_objects_costs_add_up_to() {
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
fn a_step_that_only_hands_out_the_object_held_back_still_refuses_other_bytes() {
    let (a, b) = (vec![b'a'; 89], vec![b'b'; 189]);
    let streams = [stored(&a), stored(&b)];
    let entries: Vec<Entry<'_>> = [&a, &b]
        .iter()
        .zip(&streams)
        .map(|(data, z)| Entry::Whole {
            id: hash(ObjectType::Blob, data),
            kind: ObjectType::Blob,
            size: data.len(),
            z,
        })
        .collect();
    let pack = write_pack(&entries, false);
    let mut other = pack.clone();

    other.pop();

    let mut ingest = Ingest::new(&pack, common::NO_LIMITS);

    // The budget of 1 hands out the first blob and holds the second back.
    assert_eq!(
        ingest.step(&pack, 1).map(|batch| batch.objects.len()),
        Ok(1)
    );
    assert_eq!(
        ingest.step(&other, 1),
        Err(IngestError::Read(ReadError::OtherPack))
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
        ingest.step(&pack, usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(base))
    );
    assert_eq!(ingest.no_base(), Ok(()));
    assert_eq!(ingest.step(&pack, usize::MAX), Err(missing));
    assert_eq!(ingest.step(&pack, usize::MAX), Err(missing));
    assert_eq!(ingest.no_base(), Err(missing));
    assert_eq!(ingest.give_base(ObjectType::Blob, b"hello"), Err(missing));
}

#[test]
fn the_peak_of_bases_held_is_the_most_held_at_once_and_stays_once_the_read_ends() {
    // Two thin deltas on "hello", which the caller gives, then a blob.
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let z = stored(&delta);
    let base = hash(ObjectType::Blob, b"hello");
    let on_hello = Entry::Delta {
        id: hash(ObjectType::Blob, b"hello, world"),
        base,
        size: delta.len(),
        z: &z,
    };
    let pack = write_pack(&[on_hello, on_hello], false);
    let mut ingest = Ingest::new(&pack, common::NO_LIMITS);
    let mut peaks = vec![ingest.peak_base_bytes()];

    assert_eq!(
        ingest.step(&pack, usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(base))
    );
    assert_eq!(ingest.give_base(ObjectType::Blob, b"hello"), Ok(()));
    peaks.push(ingest.peak_base_bytes());
    assert_eq!(
        ingest.step(&pack, usize::MAX).map(|b| b.next),
        Ok(Next::Done(2))
    );
    peaks.push(ingest.peak_base_bytes());

    assert_eq!(peaks, [0, 5, 5]);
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

    assert_eq!(ingest.charged(), 2);
    assert_eq!(ingest.step(&common::signed(&body), usize::MAX), Err(bad));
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

    assert_eq!(
        ingest.step(&pack, usize::MAX).map(|b| b.objects.len()),
        Ok(1)
    );
    assert_eq!(ingest.charged(), 1);
    assert_eq!(ingest.step(&pack, usize::MAX), Ok(done(Vec::new())));
    assert_eq!(ingest.no_base(), Err(unasked));
    assert_eq!(ingest.step(&pack, usize::MAX), Err(unasked));
    assert_eq!(ingest.give_base(ObjectType::Blob, b"x"), Err(unasked));
}

/// A call on a read, and what it answered.
#[derive(Debug, PartialEq, Eq)]
enum Answer {
    Step(Result<Batch, IngestError>),
    Base(Result<(), IngestError>),
}

/// Every call of a read of `pack` under `limits`, with its answer and what the read had charged
/// after it: `early` given as a blob before the first step, if any, then steps with no budget,
/// each need answered with the blob `base`, until the read ends.
fn calls(pack: &[u8], limits: Limits, early: Option<&[u8]>, base: &[u8]) -> Vec<(Answer, u64)> {
    let mut ingest = Ingest::new(pack, limits);
    let mut out = Vec::new();

    if let Some(data) = early {
        let given = ingest.give_base(ObjectType::Blob, data);

        out.push((Answer::Base(given), ingest.charged()));
    }

    // A read of two objects ends within four steps and their answers.
    while out.len() < 8 {
        let step = ingest.step(pack, usize::MAX);
        let next = step.as_ref().map(|b| b.next).map_err(|e| *e);

        out.push((Answer::Step(step), ingest.charged()));

        match next {
            Ok(Next::NeedBase(_)) => {
                let given = ingest.give_base(ObjectType::Blob, base);

                out.push((Answer::Base(given), ingest.charged()));
            }
            Ok(Next::More) => {}
            Ok(Next::Done(_)) | Err(_) => break,
        }
    }

    out
}

/// What a call answered, by the ids of the objects a step handed on.
#[derive(Debug, PartialEq, Eq)]
enum Seen {
    Step(Vec<ObjectId>, Next),
    Given,
    Refused(IngestError),
}

fn seen((answer, charged): &(Answer, u64)) -> (Seen, u64) {
    let seen = match answer {
        Answer::Step(Ok(b)) => Seen::Step(b.objects.iter().map(|o| o.id).collect(), b.next),
        Answer::Base(Ok(())) => Seen::Given,
        Answer::Step(Err(e)) | Answer::Base(Err(e)) => Seen::Refused(*e),
    };

    (seen, *charged)
}

/// An id written out, as git gives it.
fn id(hex: &str) -> ObjectId {
    ObjectId::from_hex(hex.as_bytes()).unwrap()
}

// git hash-object of "x\n", "hello", "hello, world", "", "x", "h" and "hallo".
const X_NL: &str = "587be6b4c3f93f93c489c0111bba5596147a26cb";
const HELLO: &str = "b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0";
const HELLO_WORLD: &str = "8c01d89ae06311834ee4b1fab2f0414d35f01102";
const EMPTY: &str = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const X: &str = "c1b0730e0133447badcfd47fd144e254807b06e1";
const H: &str = "be54354a9433a1e798cf17a5cddffbf581e3afa2";
const HALLO: &str = "9033296159b99df844df0d5740fc8ea1d2572a84";

/// A thin pack: the blob "x\n", then "hello, world" as a delta on "hello", which only the caller
/// has. Its first pass charges the blob's 2 bytes, the delta's 12 and its result's 12: 26.
fn thin() -> Vec<u8> {
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let (zx, zd) = (stored(b"x\n"), stored(&delta));
    let whole = Entry::Whole {
        id: id(X_NL),
        kind: ObjectType::Blob,
        size: 2,
        z: &zx,
    };
    let delta = Entry::Delta {
        id: id(HELLO_WORLD),
        base: id(HELLO),
        size: delta.len(),
        z: &zd,
    };

    write_pack(&[whole, delta], false)
}

/// A case of [`both_read`]: its name, the pack, the limits, a base given before the first step,
/// the base given when asked, and what each call answers and what the read had charged after it.
type Case<'a> = (
    &'a str,
    &'a [u8],
    Limits,
    Option<&'a [u8]>,
    &'a [u8],
    Vec<(Seen, u64)>,
);

/// Runs each case and checks what every call answers and charges against what is written out.
fn read_cases(cases: Vec<Case<'_>>) {
    for (what, pack, limits, early, base, want) in cases {
        let got = calls(pack, limits, early, base);

        assert_eq!(got.iter().map(seen).collect::<Vec<_>>(), want, "{what}");
    }
}

/// The calls of a read of [`thin`] whose base is refused with `e`, after which it had charged
/// `charged`: the refusal stays.
fn refused_base(e: ReadError, charged: u64) -> Vec<(Seen, u64)> {
    let e = IngestError::Read(e);

    vec![
        (Seen::Step(vec![id(X_NL)], Next::NeedBase(id(HELLO))), 26),
        (Seen::Refused(e), charged),
        (Seen::Refused(e), charged),
    ]
}

/// The calls of a read of [`thin`] given its base, which then charged 31.
fn read_thin() -> Vec<(Seen, u64)> {
    vec![
        (Seen::Step(vec![id(X_NL)], Next::NeedBase(id(HELLO))), 26),
        (Seen::Given, 31),
        (Seen::Step(vec![id(HELLO_WORLD)], Next::Done(2)), 31),
    ]
}

#[test]
fn a_pack_is_checked_against_its_limit_and_read_call_for_call() {
    let thin = thin();
    let (len, over) = (thin.len(), thin.len() - 1);
    let at = |max| Limits {
        max_pack_bytes: max,
        ..common::NO_LIMITS
    };
    let refused = |e| vec![(Seen::Refused(IngestError::Read(e)), 0)];

    read_cases(vec![
        (
            "no bytes",
            &[],
            common::NO_LIMITS,
            None,
            b"",
            vec![(Seen::Step(vec![], Next::Done(0)), 0)],
        ),
        (
            "one byte",
            b"P",
            common::NO_LIMITS,
            None,
            b"",
            refused(ReadError::NotAPack),
        ),
        (
            "exactly at its limit",
            &thin,
            at(len),
            None,
            b"hello",
            read_thin(),
        ),
        (
            "one byte over",
            &thin,
            at(over),
            None,
            b"hello",
            refused(ReadError::PackTooLarge {
                len: len as u64,
                max: over,
            }),
        ),
    ]);
}

#[test]
fn a_base_given_checks_unasked_total_room_and_hash_in_order() {
    let (thin, at) = (thin(), At::Base(id(HELLO)));
    let room = |max| Limits {
        max_base_bytes: max,
        ..common::NO_LIMITS
    };
    let total = |max| Limits {
        max_total_bytes: max,
        ..common::NO_LIMITS
    };
    let wrong = |given| ReadError::WrongBase {
        asked: id(HELLO),
        given: id(given),
    };
    let unasked = || (Seen::Refused(IngestError::Read(ReadError::UnaskedBase)), 26);
    // "x" as a delta on the empty blob, a base of no bytes: charged 4 and 1.
    let ze = stored(&[0, 1, 1, b'x']);
    let on_empty = write_pack(
        &[Entry::Delta {
            id: id(X),
            base: id(EMPTY),
            size: 4,
            z: &ze,
        }],
        false,
    );
    let empty_read = vec![
        (Seen::Step(vec![], Next::NeedBase(id(EMPTY))), 5),
        (Seen::Given, 5),
        (Seen::Step(vec![id(X)], Next::Done(1)), 5),
    ];
    let none = common::NO_LIMITS;

    read_cases(vec![
        (
            "the one asked for",
            &thin,
            none,
            None,
            b"hello",
            read_thin(),
        ),
        ("no bytes, the one", &on_empty, none, None, b"", empty_read),
        (
            "no bytes, not the one",
            &thin,
            none,
            None,
            b"",
            refused_base(wrong(EMPTY), 26),
        ),
        (
            "one byte, not the one",
            &thin,
            none,
            None,
            b"h",
            refused_base(wrong(H), 27),
        ),
        (
            "not the one",
            &thin,
            none,
            None,
            b"hallo",
            refused_base(wrong(HALLO), 31),
        ),
        (
            "exactly at the room",
            &thin,
            room(5),
            None,
            b"hello",
            read_thin(),
        ),
        (
            "one byte over the room",
            &thin,
            room(4),
            None,
            b"hello",
            refused_base(ReadError::BasesTooLarge { at, max: 4 }, 31),
        ),
        // The room is checked before the hash: a base that is both is refused for the room.
        (
            "over the room, not the one",
            &thin,
            room(4),
            None,
            b"hallo",
            refused_base(ReadError::BasesTooLarge { at, max: 4 }, 31),
        ),
        (
            "exactly at the total",
            &thin,
            total(31),
            None,
            b"hello",
            read_thin(),
        ),
        (
            "one byte over the total",
            &thin,
            total(30),
            None,
            b"hello",
            refused_base(ReadError::TotalTooLarge { at, max: 30 }, 26),
        ),
        (
            "nobody asked for",
            &thin,
            none,
            Some(b"hello"),
            b"hello",
            vec![unasked(), unasked()],
        ),
    ]);
}
