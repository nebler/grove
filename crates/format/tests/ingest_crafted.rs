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
use flate2::write::ZlibEncoder;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    At, Batch, Content, DeltaBase, IngestError, Ingested, Limits, Next, ReadError, Stream,
};
use std::collections::BTreeMap;
use std::io::Write;

fn stored(data: &[u8]) -> Vec<u8> {
    let mut z = ZlibEncoder::new(Vec::new(), Compression::none());

    z.write_all(data).unwrap();
    z.finish().unwrap()
}

#[test]
fn each_budget_makes_the_batches_the_objects_costs_add_up_to() {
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
    let record = size_of::<Ingested>();
    let cost_t = record + 29;

    let the_trailer_then_the_end = [(vec![], Next::More), (vec![], Next::Done(4))];

    assert_eq!(
        batches(1),
        [
            &[
                (vec![a], Next::More),
                (vec![b], Next::More),
                (vec![t], Next::More),
                (vec![c], Next::More),
            ][..],
            &the_trailer_then_the_end,
        ]
        .concat()
    );
    assert_eq!(
        batches(usize::MAX),
        [(vec![a, b, t, c], Next::More), (vec![], Next::Done(4))]
    );
    assert_eq!(
        batches(2 * record),
        [
            (vec![a, b], Next::More),
            (vec![t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
    assert_eq!(
        batches(record + cost_t),
        [
            &[(vec![a, b], Next::More), (vec![t, c], Next::More)][..],
            &the_trailer_then_the_end,
        ]
        .concat()
    );
}

#[test]
fn every_vector_an_object_hands_on_has_a_capacity_of_its_length() {
    let tree = [&b"100644 a\0"[..], &[7; 20]].concat();
    let commit = b"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nm\n".to_vec();
    let (zt, zc) = (stored(&tree), stored(&commit));
    let pack = write_pack(
        &[
            Entry::Whole {
                id: hash(ObjectType::Tree, &tree),
                kind: ObjectType::Tree,
                size: tree.len(),
                z: &zt,
            },
            Entry::Whole {
                id: hash(ObjectType::Commit, &commit),
                kind: ObjectType::Commit,
                size: commit.len(),
                z: &zc,
            },
        ],
        false,
    );
    let read = ingest_all(&pack, &BTreeMap::new(), usize::MAX).unwrap();
    let spare: Vec<usize> = read
        .objects
        .iter()
        .map(|o| match &o.content {
            Content::Commit(d) | Content::Tree(d) | Content::Tag(d) => d.capacity() - d.len(),
            Content::Blob => usize::MAX,
        })
        .collect();

    assert_eq!(spare, [0, 0]);
}

#[test]
fn a_whole_entry_and_a_delta_are_located_by_their_range_and_a_delta_names_its_bases_entry() {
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

    assert_eq!(
        read.objects,
        [
            Ingested {
                id,
                size: 5,
                entry: 12..29,
                base: None,
                content: Content::Blob,
            },
            Ingested {
                id: hash(ObjectType::Blob, &made),
                size: 12,
                entry: 29..73,
                base: Some(DeltaBase::At(12)),
                content: Content::Blob,
            },
        ]
    );
}

#[test]
fn an_object_that_does_not_fit_a_batch_is_the_first_the_next_call_hands_on() {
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
    let budget = size_of::<Ingested>() + 1;
    let mut stream = Stream::new(common::NO_LIMITS);
    let first = stream.feed(&pack, budget).unwrap();
    let second = stream.feed(&pack[first.used..], budget).unwrap();
    let ids = |batch: &Batch| batch.objects.iter().map(|o| o.id).collect::<Vec<_>>();

    assert_eq!(ids(&first), [hash(ObjectType::Blob, &a)]);
    assert_eq!(first.used, pack.len() - 20);
    assert_eq!(ids(&second), [hash(ObjectType::Blob, &b)]);
    assert_eq!(second.used, 20);
}

#[test]
fn after_an_error_every_call_returns_it_again() {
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
    let mut stream = Stream::new(common::NO_LIMITS);
    let missing = IngestError::Read(ReadError::MissingBase(base));

    assert_eq!(
        stream.feed(&pack, usize::MAX).map(|b| b.next),
        Ok(Next::More)
    );
    assert_eq!(
        stream.finish(usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(base))
    );
    assert_eq!(stream.no_base(), Ok(()));
    assert_eq!(stream.finish(usize::MAX), Err(missing));
    assert_eq!(stream.finish(usize::MAX), Err(missing));
    assert_eq!(stream.feed(&pack, usize::MAX), Err(missing));
    assert_eq!(stream.no_base(), Err(missing));
    assert_eq!(stream.give_base(ObjectType::Blob, b"hello"), Err(missing));
    assert_eq!(stream.read(b"x"), Err(missing));
}

#[test]
fn the_peak_of_bases_held_is_the_most_the_cache_held_at_once_and_stays_once_the_read_ends() {
    let delta = [5, 12, 0x90, 5, 7, b',', b' ', b'w', b'o', b'r', b'l', b'd'];
    let other = [5, 12, 0x90, 5, 7, b',', b' ', b'W', b'o', b'r', b'l', b'd'];
    let (z, other_z) = (stored(&delta), stored(&other));
    let base = hash(ObjectType::Blob, b"hello");
    let on_hello = |id, z| Entry::Delta {
        id,
        base,
        size: delta.len(),
        z,
    };
    let pack = write_pack(
        &[
            on_hello(hash(ObjectType::Blob, b"hello, world"), &z),
            on_hello(hash(ObjectType::Blob, b"hello, World"), &other_z),
        ],
        false,
    );
    let mut stream = Stream::new(common::NO_LIMITS);
    let mut peaks = vec![stream.counts().peak_base_bytes];
    let slot = 128;

    stream.feed(&pack, usize::MAX).unwrap();
    assert_eq!(
        stream.finish(usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(base))
    );
    assert_eq!(stream.give_base(ObjectType::Blob, b"hello"), Ok(()));
    peaks.push(stream.counts().peak_base_bytes);

    loop {
        let batch = stream.finish(usize::MAX).unwrap();

        match batch.next {
            Next::Read { at, len } => stream.read(&pack[at..at + len]).unwrap(),
            Next::Done(_) => break,
            Next::More | Next::NeedBase(_) => panic!("{:?}", batch.next),
        }
    }

    peaks.push(stream.counts().peak_base_bytes);

    assert_eq!(peaks, [0, 5 + slot, 5 + 12 + 12 + 3 * slot]);
}

#[test]
fn a_pack_refused_at_an_entry_charges_what_it_read_before() {
    let body = [
        &b"PACK\0\0\0\x02\0\0\0\x02"[..],
        &[0x32],
        &stored(b"x\n"),
        &[0x51],
        &stored(b"y"),
    ]
    .concat();
    let mut stream = Stream::new(common::NO_LIMITS);
    let bad = IngestError::Read(ReadError::BadType {
        number: 5,
        offset: 12 + 1 + 13,
    });

    assert_eq!(stream.feed(&common::signed(&body), usize::MAX), Err(bad));
    assert_eq!(stream.counts().charged, 2);
}

#[test]
fn after_the_end_a_finish_ends_again_and_an_answer_fails_the_read_as_one_nobody_asked_for() {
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
    let mut stream = Stream::new(common::NO_LIMITS);
    let unasked = IngestError::Read(ReadError::UnaskedBase);
    let done = Batch {
        objects: Vec::new(),
        used: 0,
        next: Next::Done(1),
    };

    assert_eq!(
        stream.feed(&pack, usize::MAX).map(|b| b.objects.len()),
        Ok(1)
    );
    assert_eq!(stream.counts().charged, 1);
    assert_eq!(stream.finish(usize::MAX), Ok(done));
    assert_eq!(stream.no_base(), Err(unasked));
    assert_eq!(stream.finish(usize::MAX), Err(unasked));
    assert_eq!(stream.give_base(ObjectType::Blob, b"x"), Err(unasked));
}

#[derive(Debug, PartialEq, Eq)]
enum Seen {
    Step(Vec<ObjectId>, Next),
    Given,
    Refused(IngestError),
}

fn calls(pack: &[u8], limits: Limits, early: Option<&[u8]>, base: &[u8]) -> Vec<(Seen, u64)> {
    let mut stream = Stream::new(limits);
    let mut out = Vec::new();
    let seen = |result: Result<Batch, IngestError>| match result {
        Ok(b) => Seen::Step(b.objects.iter().map(|o| o.id).collect(), b.next),
        Err(e) => Seen::Refused(e),
    };
    let given = |result: Result<(), IngestError>| match result {
        Ok(()) => Seen::Given,
        Err(e) => Seen::Refused(e),
    };

    if let Some(data) = early {
        out.push((
            given(stream.give_base(ObjectType::Blob, data)),
            stream.counts().charged,
        ));
    }

    let mut next = stream.feed(pack, usize::MAX);

    while out.len() < 10 {
        let step = next.as_ref().map(|b| b.next).map_err(|e| *e);

        out.push((seen(next), stream.counts().charged));

        match step {
            Ok(Next::NeedBase(_)) => {
                out.push((
                    given(stream.give_base(ObjectType::Blob, base)),
                    stream.counts().charged,
                ));
            }
            Ok(Next::Read { at, len }) => stream.read(&pack[at..at + len]).unwrap(),
            Ok(Next::More) => {}
            Ok(Next::Done(_)) => break,
            Err(_) => {}
        }

        if let [.., (Seen::Refused(_), _), (Seen::Refused(_), _)] = out[..] {
            break;
        }

        next = stream.finish(usize::MAX);
    }

    out
}

fn id(hex: &str) -> ObjectId {
    ObjectId::from_hex(hex.as_bytes()).unwrap()
}

const X_NL: &str = "587be6b4c3f93f93c489c0111bba5596147a26cb";
const HELLO: &str = "b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0";
const HELLO_WORLD: &str = "8c01d89ae06311834ee4b1fab2f0414d35f01102";
const EMPTY: &str = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const X: &str = "c1b0730e0133447badcfd47fd144e254807b06e1";
const H: &str = "be54354a9433a1e798cf17a5cddffbf581e3afa2";
const HALLO: &str = "9033296159b99df844df0d5740fc8ea1d2572a84";

const READ_BACK: u64 = 12 + 23;

const DELTA_STREAM: Next = Next::Read { at: 47, len: 23 };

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

    assert_eq!(READ_BACK, delta_size(&delta) + zd.len() as u64);

    write_pack(&[whole, delta], false)
}

fn delta_size(entry: &Entry<'_>) -> u64 {
    match entry {
        Entry::Delta { size, .. } | Entry::Whole { size, .. } => *size as u64,
    }
}

type Case<'a> = (
    &'a str,
    &'a [u8],
    Limits,
    Option<&'a [u8]>,
    &'a [u8],
    Vec<(Seen, u64)>,
);

fn read_cases(cases: Vec<Case<'_>>) {
    for (what, pack, limits, early, base, want) in cases {
        assert_eq!(calls(pack, limits, early, base), want, "{what}");
    }
}

fn refused_base(e: ReadError, charged: u64) -> Vec<(Seen, u64)> {
    let e = IngestError::Read(e);

    vec![
        (Seen::Step(vec![id(X_NL)], Next::More), 14),
        (Seen::Step(vec![], Next::NeedBase(id(HELLO))), 14),
        (Seen::Refused(e), charged),
        (Seen::Refused(e), charged),
    ]
}

fn read_thin() -> Vec<(Seen, u64)> {
    vec![
        (Seen::Step(vec![id(X_NL)], Next::More), 14),
        (Seen::Step(vec![], Next::NeedBase(id(HELLO))), 14),
        (Seen::Given, 19),
        (Seen::Step(vec![], DELTA_STREAM), 19 + READ_BACK),
        (
            Seen::Step(vec![id(HELLO_WORLD)], Next::Done(2)),
            19 + READ_BACK + 12,
        ),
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

    read_cases(vec![
        (
            "no bytes",
            &[],
            common::NO_LIMITS,
            None,
            b"",
            vec![
                (Seen::Step(vec![], Next::More), 0),
                (Seen::Step(vec![], Next::Done(0)), 0),
            ],
        ),
        (
            "one byte",
            b"P",
            common::NO_LIMITS,
            None,
            b"",
            vec![
                (Seen::Step(vec![], Next::More), 0),
                (
                    Seen::Refused(IngestError::Read(ReadError::Truncated { offset: 1 })),
                    0,
                ),
                (
                    Seen::Refused(IngestError::Read(ReadError::Truncated { offset: 1 })),
                    0,
                ),
            ],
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
            vec![
                (
                    Seen::Refused(IngestError::Read(ReadError::PackTooLarge {
                        len: len as u64,
                        max: over,
                    })),
                    14,
                ),
                (
                    Seen::Refused(IngestError::Read(ReadError::PackTooLarge {
                        len: len as u64,
                        max: over,
                    })),
                    14,
                ),
            ],
        ),
    ]);
}

#[test]
fn a_base_given_checks_unasked_total_and_hash_in_order_and_is_asked_again_if_it_was_not_kept() {
    let thin = thin();
    let total = |max| Limits {
        max_total_bytes: max,
        ..common::NO_LIMITS
    };
    let wrong = |given| ReadError::WrongBase {
        asked: id(HELLO),
        given: id(given),
    };
    let unasked = || (Seen::Refused(IngestError::Read(ReadError::UnaskedBase)), 0);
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
        (Seen::Step(vec![], Next::More), 4),
        (Seen::Step(vec![], Next::NeedBase(id(EMPTY))), 4),
        (Seen::Given, 4),
        (
            Seen::Step(
                vec![],
                Next::Read {
                    at: 33,
                    len: ze.len(),
                },
            ),
            4 + 4 + ze.len() as u64,
        ),
        (
            Seen::Step(vec![id(X)], Next::Done(1)),
            4 + 4 + ze.len() as u64 + 1,
        ),
    ];
    let none = common::NO_LIMITS;
    let no_cache = Limits {
        max_base_bytes: 0,
        ..none
    };
    let asked_twice = vec![
        (Seen::Step(vec![id(X_NL)], Next::More), 14),
        (Seen::Step(vec![], Next::NeedBase(id(HELLO))), 14),
        (Seen::Given, 19),
        (Seen::Step(vec![], Next::NeedBase(id(HELLO))), 19),
        (Seen::Given, 24),
        (Seen::Step(vec![], DELTA_STREAM), 24 + READ_BACK),
        (
            Seen::Step(vec![id(HELLO_WORLD)], Next::Done(2)),
            24 + READ_BACK + 12,
        ),
    ];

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
            refused_base(wrong(EMPTY), 14),
        ),
        (
            "one byte, not the one",
            &thin,
            none,
            None,
            b"h",
            refused_base(wrong(H), 15),
        ),
        (
            "not the one",
            &thin,
            none,
            None,
            b"hallo",
            refused_base(wrong(HALLO), 19),
        ),
        (
            "a cache with no room asks for it again",
            &thin,
            no_cache,
            None,
            b"hello",
            asked_twice,
        ),
        (
            "exactly at the total",
            &thin,
            total(19 + READ_BACK + 12),
            None,
            b"hello",
            read_thin(),
        ),
        (
            "over the total with the base",
            &thin,
            total(18),
            None,
            b"hello",
            refused_base(
                ReadError::TotalTooLarge {
                    at: At::Base(id(HELLO)),
                    max: 18,
                },
                14,
            ),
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
