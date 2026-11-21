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

fn size_len(size: u64) -> usize {
    let mut len = 1;
    let mut rest = size >> 4;

    while rest > 0 {
        len += 1;
        rest >>= 7;
    }

    len
}

fn distance_len(d: u64) -> usize {
    let mut len = 1;
    let mut rest = d >> 7;

    while rest > 0 {
        len += 1;
        rest = (rest - 1) >> 7;
    }

    len
}

type Kept = (
    ObjectId,
    ObjectType,
    usize,
    Option<Vec<u8>>,
    Option<(ObjectId, usize, Vec<u8>)>,
    Option<Vec<u8>>,
);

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

fn kept_by_git_thin(thin: &[u8], git: &Git, mine: &Objects) -> Vec<Kept> {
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

type Handed = (
    ObjectId,
    ObjectType,
    Option<Vec<u8>>,
    Result<Vec<u8>, (ObjectId, usize, Vec<u8>)>,
);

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
