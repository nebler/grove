//! Reading a push's pack for a store (`pack::Ingest`): packs git made, read into what a store
//! keeps, checked against what git says is in them; and the batches a budget makes.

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
    Arrived, Git, NO_LIMITS, Objects, ReadAll, history_with_deltas, read_all, write_pack,
};
use flate2::Compression;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    Batch, Content, Entry, Ingest, IngestError, Ingested, Next, ReadError, StoredDelta,
};
use std::collections::BTreeMap;
use std::io::{Read, Write};

/// What a read handed on: each batch's ids and what came next, and every object.
struct IngestAll {
    batches: Vec<(Vec<ObjectId>, Next)>,
    objects: Vec<Ingested>,
}

/// Reads `pack` to the end in steps of `budget`, answering each base asked for from `outside`.
fn ingest_all(pack: &[u8], outside: &Objects, budget: usize) -> Result<IngestAll, IngestError> {
    let mut ingest = Ingest::new(pack, NO_LIMITS)?;
    let mut all = IngestAll {
        batches: Vec::new(),
        objects: Vec::new(),
    };

    loop {
        let Batch { objects, next } = ingest.step(budget)?;

        all.batches
            .push((objects.iter().map(|o| o.id).collect(), next));
        all.objects.extend(objects);

        match next {
            Next::More => {}
            Next::NeedBase(id) => match outside.get(&id) {
                Some((kind, data)) => ingest.give_base(*kind, data)?,
                None => ingest.no_base()?,
            },
            Next::Done(_) => return Ok(all),
        }
    }
}

/// The bytes git's minimal varint of `size` takes in an entry's header: 4 bits, then 7 a byte.
fn size_len(size: u64) -> usize {
    let mut len = 1;
    let mut rest = size >> 4;

    while rest > 0 {
        len += 1;
        rest >>= 7;
    }

    len
}

/// The bytes git's encoding of an ofs-delta's distance `d` takes: 7 bits a byte, each byte
/// after the first adding 1.
fn distance_len(d: u64) -> usize {
    let mut len = 1;
    let mut rest = d >> 7;

    while rest > 0 {
        len += 1;
        rest = (rest - 1) >> 7;
    }

    len
}

/// An object as git says a store should keep it: its id, type and size; for a whole entry the
/// pack's zlib stream (for a delta, `None`: the store compresses the result itself); the delta's
/// base, size and stream; and the inflated bytes of all but a blob.
type Kept = (
    ObjectId,
    ObjectType,
    usize,
    Option<Vec<u8>>,
    Option<(ObjectId, usize, Vec<u8>)>,
    Option<Vec<u8>>,
);

/// What a store should keep of each object of `pack`, from `git verify-pack -v` (each entry's
/// type, size, size in the pack, offset and, for a delta, base) and `git cat-file`.
fn kept_by_git(pack: &[u8], objects: &Objects, ofs: bool) -> Vec<Kept> {
    let other = Git::new();
    let file = other.dir.join("test.pack");

    std::fs::write(&file, pack).unwrap();
    other.run(&["index-pack", file.to_str().unwrap()]);

    let verify = other.run(&[
        "verify-pack",
        "-v",
        file.with_extension("idx").to_str().unwrap(),
    ]);
    let lines: Vec<Vec<&str>> = verify
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>())
        .filter(|f| f.len() >= 5 && ObjectId::from_hex(f[0].as_bytes()).is_some())
        .collect();
    let offsets: BTreeMap<&str, u64> = lines
        .iter()
        .map(|f| (f[0], f[4].parse().unwrap()))
        .collect();
    let mut kept: Vec<Kept> = lines
        .iter()
        .map(|f| {
            let id = ObjectId::from_hex(f[0].as_bytes()).unwrap();
            let (kind, data) = &objects[&id];
            let size: u64 = f[2].parse().unwrap();
            let in_pack: usize = f[3].parse().unwrap();
            let offset: u64 = f[4].parse().unwrap();
            let entry = &pack[offset as usize..offset as usize + in_pack];
            let data_kept = (*kind != ObjectType::Blob).then(|| data.clone());

            match f.get(6) {
                None => {
                    let z = entry[size_len(size)..].to_vec();

                    (id, *kind, data.len(), Some(z), None, data_kept)
                }
                Some(base) => {
                    let header = size_len(size)
                        + if ofs {
                            distance_len(offset - offsets[base])
                        } else {
                            20
                        };
                    let base = ObjectId::from_hex(base.as_bytes()).unwrap();
                    let delta = (base, size as usize, entry[header..].to_vec());

                    (id, *kind, data.len(), None, Some(delta), data_kept)
                }
            }
        })
        .collect();

    kept.sort_by_key(|k| k.0);
    kept
}

/// What the read kept, in the same shape, by id; a delta's result's own stream, which the store
/// compresses itself, is checked to inflate to git's object and left out.
fn kept_by_ingest(read: &IngestAll, objects: &Objects) -> Vec<Kept> {
    let mut kept: Vec<Kept> = read
        .objects
        .iter()
        .map(|o| {
            let delta = o.delta.as_ref().map(|d| (d.base, d.size, d.z.clone()));
            let z = if delta.is_some() {
                assert_eq!(inflated(&o.z), objects[&o.id].1, "{}", o.id);
                None
            } else {
                Some(o.z.clone())
            };

            (
                o.id,
                o.content.kind(),
                o.size,
                z,
                delta,
                o.content.data().map(<[u8]>::to_vec),
            )
        })
        .collect();

    kept.sort_by_key(|k| k.0);
    kept
}

/// `z` inflated by flate2 directly, not by the crate.
fn inflated(z: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();

    ZlibDecoder::new(z).read_to_end(&mut out).unwrap();
    out
}

#[test]
fn keeps_what_git_says_of_a_pack_of_whole_objects_of_ofs_deltas_and_of_ref_deltas() {
    let git = history_with_deltas();
    let objects = git.objects();

    for (flags, ofs) in [
        (&["--window=0"][..], false),
        (&["--delta-base-offset"], true),
        (&[], false),
    ] {
        let pack = git.pack(&["main", "v1"], flags);
        let read = ingest_all(&pack, &BTreeMap::new(), 8 << 20).unwrap();
        let by_git = kept_by_git(&pack, &objects, ofs);

        assert_eq!(kept_by_ingest(&read, &objects), by_git, "{flags:?}");
        assert_eq!(by_git.len(), objects.len());
    }
}

#[test]
fn a_pack_of_deltas_keeps_some_deltas() {
    let git = history_with_deltas();
    let pack = git.pack(&["main", "v1"], &["--delta-base-offset"]);
    let read = ingest_all(&pack, &BTreeMap::new(), 8 << 20).unwrap();

    assert_eq!(
        read.objects.iter().filter(|o| o.delta.is_some()).count(),
        Git::deltas_in(&pack)
    );
    assert!(Git::deltas_in(&pack) >= 4);
}

#[test]
fn reads_a_thin_pack_with_its_bases_given_and_keeps_each_delta_on_a_base_outside_it() {
    let git = history_with_deltas();
    let objects = git.objects();
    let thin = git.pack(&["main", "^main~1"], &["--thin"]);
    let read = ingest_all(&thin, &objects, 8 << 20).unwrap();
    let asked: Vec<ObjectId> = read
        .batches
        .iter()
        .filter_map(|(_, next)| match next {
            Next::NeedBase(id) => Some(*id),
            Next::More | Next::Done(_) => None,
        })
        .collect();
    let in_pack: Vec<ObjectId> = read.objects.iter().map(|o| o.id).collect();

    assert!(!asked.is_empty());

    for id in &asked {
        assert!(!in_pack.contains(id), "{id} is in the pack");
        assert!(
            read.objects
                .iter()
                .any(|o| o.delta.as_ref().map(|d| d.base) == Some(*id))
        );
    }

    // The thin pack's objects as git has them, but for the bases outside it.
    let mine: Objects = in_pack
        .iter()
        .map(|id| (*id, objects[id].clone()))
        .collect();

    assert_eq!(kept_by_ingest(&read, &objects).len(), mine.len());
    assert_eq!(
        kept_by_ingest(&read, &objects),
        kept_by_git_thin(&thin, &git, &mine)
    );
}

/// What a store should keep of a thin pack: `kept_by_git` of the pack git completes with
/// `index-pack --fix-thin`, for the objects the thin pack holds, with each delta on a base
/// outside it as the thin pack has it.
fn kept_by_git_thin(thin: &[u8], git: &Git, mine: &Objects) -> Vec<Kept> {
    // index-pack keeps the thin pack's entries as they are and appends the bases.
    let completed = git.copy();
    let file = completed.dir.join("thin.pack");

    completed.bytes(
        thin,
        &[
            "index-pack",
            "--stdin",
            "--fix-thin",
            file.to_str().unwrap(),
        ],
    );

    let fixed = std::fs::read(&file).unwrap();
    let all = kept_by_git(&fixed, &git.objects(), false);

    all.into_iter()
        .filter(|k| mine.contains_key(&k.0))
        .collect()
}

#[test]
fn refuses_a_thin_pack_whose_base_is_withheld_naming_the_first_one_asked_for() {
    let git = history_with_deltas();
    let thin = git.pack(&["main", "^main~1"], &["--thin"]);
    let first = read_all(&thin, &git.objects(), NO_LIMITS).unwrap().asked[0];

    assert_eq!(
        ingest_all(&thin, &BTreeMap::new(), 8 << 20).err(),
        Some(IngestError::Read(ReadError::MissingBase(first)))
    );
}

#[test]
fn after_an_error_every_call_returns_it_again() {
    let git = history_with_deltas();
    let thin = git.pack(&["main", "^main~1"], &["--thin"]);
    let mut ingest = Ingest::new(&thin, NO_LIMITS).unwrap();
    let error = loop {
        match ingest.step(usize::MAX) {
            Ok(Batch {
                next: Next::NeedBase(_),
                ..
            }) => ingest.no_base().unwrap(),
            Ok(_) => {}
            Err(error) => break error,
        }
    };

    assert_eq!(ingest.step(usize::MAX), Err(error));
    assert_eq!(ingest.no_base(), Err(error));
    assert_eq!(ingest.give_base(ObjectType::Blob, b"x"), Err(error));
}

/// An object as the reader hands it on: id, type, its data unless it is a blob, and how it
/// arrived: the pack's stream of a whole object, or its delta's base, size and stream.
type Handed = (
    ObjectId,
    ObjectType,
    Option<Vec<u8>>,
    Result<Vec<u8>, (ObjectId, usize, Vec<u8>)>,
);

/// Every object a read handed on, in order, as [`Handed`]. These packs are git's, which holds
/// no delta on itself: an object without a delta came whole.
fn as_reader_gives(read: &IngestAll) -> Vec<Handed> {
    read.objects
        .iter()
        .map(|o| {
            let arrived = match &o.delta {
                Some(d) => Err((d.base, d.size, d.z.clone())),
                None => Ok(o.z.clone()),
            };

            (
                o.id,
                o.content.kind(),
                o.content.data().map(<[u8]>::to_vec),
                arrived,
            )
        })
        .collect()
}

fn reader_gives(read: &ReadAll) -> Vec<Handed> {
    read.order
        .iter()
        .map(|id| {
            let o = &read.objects[id];
            let arrived = match &o.arrived {
                Some(Arrived::Whole(z)) => Ok(z.clone()),
                Some(Arrived::Delta(base, size, z)) => Err((*base, *size, z.clone())),
                None => panic!("{id}: a delta on itself in a pack git made"),
            };

            (
                *id,
                o.kind,
                (o.kind != ObjectType::Blob).then(|| o.data.clone()),
                arrived,
            )
        })
        .collect()
}

#[test]
fn hands_on_the_objects_the_reader_alone_does_in_its_order_whatever_the_budget() {
    let git = history_with_deltas();
    let objects = git.objects();
    let packs = [
        git.pack(&["main", "v1"], &["--window=0"]),
        git.pack(&["main", "v1"], &["--delta-base-offset"]),
        git.pack(&["main", "v1"], &[]),
        git.pack(&["main", "^main~1"], &["--thin"]),
    ];

    for pack in &packs {
        let alone = read_all(pack, &objects, NO_LIMITS).unwrap();

        for budget in [0, 1, 4096, usize::MAX] {
            let read = ingest_all(pack, &objects, budget).unwrap();

            assert_eq!(as_reader_gives(&read), reader_gives(&alone), "{budget}");
        }
    }
}

/// A zlib stream of `data` in stored blocks: `data.len() + 11` bytes, whatever `data` is.
fn stored(data: &[u8]) -> Vec<u8> {
    let mut z = ZlibEncoder::new(Vec::new(), Compression::none());

    z.write_all(data).unwrap();
    z.finish().unwrap()
}

#[test]
fn a_budget_makes_the_batches_written_here() {
    // Blobs a, b and c keep 100, 200 and 300 bytes (a blob keeps only its stream); the tree
    // keeps its 40-byte stream and its 29 bytes.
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
    assert_eq!(batches(pack.len()), [(vec![a, b, t, c], Next::Done(4))]);
    // The largest object's: a and b fill it; the tree, then c, would go over.
    assert_eq!(
        batches(300),
        [
            (vec![a, b], Next::More),
            (vec![t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
    // Under the largest: b and the tree come to 269, over it, and c comes alone.
    assert_eq!(
        batches(250),
        [
            (vec![a], Next::More),
            (vec![b], Next::More),
            (vec![t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
    assert_eq!(
        batches(269),
        [
            (vec![a], Next::More),
            (vec![b, t], Next::More),
            (vec![c], Next::More),
            (vec![], Next::Done(4)),
        ]
    );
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
            delta: None,
            content: Content::Blob,
        }
    );
    assert_eq!(
        (from_delta.size, &from_delta.delta, inflated(&from_delta.z)),
        (
            12,
            &Some(StoredDelta {
                base: id,
                size: delta.len(),
                z: zd
            }),
            made
        )
    );
}
