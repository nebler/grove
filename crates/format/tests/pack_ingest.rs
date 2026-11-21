//! Reading a push's pack for a store (`pack::Ingest`): packs git made, read into what a store
//! keeps, checked against what git says is in them. The packs the tests build by hand are read
//! in `ingest_crafted.rs`.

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
    Arrived, Git, IngestAll, NO_LIMITS, Objects, ReadAll, history_with_deltas, ingest_all, read_all,
};
use flate2::read::ZlibDecoder;
use grove_format::object::{ObjectId, ObjectType};
use grove_format::pack::{Arrival, IngestError, Next, ReadError};
use std::collections::BTreeMap;
use std::io::Read;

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
            let delta = o.arrival.kept().map(|d| (d.base, d.size, d.z.clone()));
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
fn each_delta_a_pack_holds_is_kept_as_it_arrived() {
    let git = history_with_deltas();
    let pack = git.pack(&["main", "v1"], &["--delta-base-offset"]);
    let read = ingest_all(&pack, &BTreeMap::new(), 8 << 20).unwrap();

    assert_eq!(
        read.objects
            .iter()
            .filter(|o| o.arrival.kept().is_some())
            .count(),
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
                .any(|o| o.arrival.kept().map(|d| d.base) == Some(*id))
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

/// The base of the first delta in `thin` whose base is not in it, from git: `index-pack
/// --fix-thin` completes the pack, appending the bases after the thin pack's entries, and
/// `verify-pack -v` lists each entry with its offset and a delta's base.
fn first_base_outside(thin: &[u8], git: &Git) -> ObjectId {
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

    let listed = completed.run(&["verify-pack", "-v", file.to_str().unwrap()]);
    // id, type, size, size in pack, offset, and for a delta its depth and base.
    let mut entries: Vec<(usize, ObjectId, Option<ObjectId>)> = listed
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let id = ObjectId::from_hex(f.first()?.as_bytes())?;
            let base = f.get(6).and_then(|b| ObjectId::from_hex(b.as_bytes()));

            Some((f.get(4)?.parse().ok()?, id, base))
        })
        .collect();

    entries.sort();
    entries.truncate(u32::from_be_bytes(thin[8..12].try_into().unwrap()) as usize);

    let inside: Vec<ObjectId> = entries.iter().map(|e| e.1).collect();

    entries
        .iter()
        .find_map(|e| e.2.filter(|base| !inside.contains(base)))
        .unwrap()
}

#[test]
fn refuses_a_thin_pack_whose_base_is_withheld_naming_the_first_one_asked_for() {
    let git = history_with_deltas();
    let thin = git.pack(&["main", "^main~1"], &["--thin"]);
    let first = first_base_outside(&thin, &git);

    assert_eq!(
        ingest_all(&thin, &BTreeMap::new(), 8 << 20).err(),
        Some(IngestError::Read(ReadError::MissingBase(first)))
    );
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
/// no delta on itself.
fn as_reader_gives(read: &IngestAll) -> Vec<Handed> {
    read.objects
        .iter()
        .map(|o| {
            let arrived = match &o.arrival {
                Arrival::Delta(d) => Err((d.base, d.size, d.z.clone())),
                Arrival::Whole => Ok(o.z.clone()),
                Arrival::OwnBase => panic!("{}: a delta on itself in a pack git made", o.id),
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
