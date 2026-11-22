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
    Entry, Git, IngestAll, NO_LIMITS, Objects, ReadAll, history_with_deltas, ingest_all, read_all,
    write_pack,
};
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{DeltaBase, IngestError, Next, ReadError};
use std::collections::BTreeMap;

type Kept = (
    ObjectId,
    ObjectType,
    usize,
    std::ops::Range<usize>,
    Option<DeltaBase>,
    Option<Vec<u8>>,
);

fn kept_by_git(pack: &[u8], objects: &Objects, inside: usize) -> Vec<Kept> {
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
    let offsets: BTreeMap<&str, usize> = lines
        .iter()
        .map(|f| (f[0], f[4].parse().unwrap()))
        .collect();
    let mut kept: Vec<Kept> = lines
        .iter()
        .filter(|f| f[4].parse::<usize>().unwrap() < inside)
        .map(|f| {
            let id = ObjectId::from_hex(f[0].as_bytes()).unwrap();
            let (kind, data) = &objects[&id];
            let in_pack: usize = f[3].parse().unwrap();
            let offset: usize = f[4].parse().unwrap();
            let data_kept = (*kind != ObjectType::Blob).then(|| data.clone());
            let base = f.get(6).map(|base| match offsets[base] {
                at if at < inside => DeltaBase::At(at),
                _ => DeltaBase::Id(ObjectId::from_hex(base.as_bytes()).unwrap()),
            });

            (
                id,
                *kind,
                data.len(),
                offset..offset + in_pack,
                base,
                data_kept,
            )
        })
        .collect();

    kept.sort_by_key(|k| k.0);
    kept
}

fn kept_by_ingest(read: &IngestAll) -> Vec<Kept> {
    let mut kept: Vec<Kept> = read
        .objects
        .iter()
        .map(|o| {
            (
                o.id,
                o.content.kind(),
                o.size,
                o.entry.clone(),
                o.base,
                o.content.data().map(<[u8]>::to_vec),
            )
        })
        .collect();

    kept.sort_by_key(|k| k.0);
    kept
}

#[test]
fn locates_each_entry_and_its_base_where_git_says_in_a_pack_of_whole_objects_ofs_and_ref_deltas() {
    let git = history_with_deltas();
    let objects = git.objects();

    for flags in [&["--window=0"][..], &["--delta-base-offset"], &[]] {
        let pack = git.pack(&["main", "v1"], flags);
        let read = ingest_all(&pack, &BTreeMap::new(), 8 << 20).unwrap();
        let by_git = kept_by_git(&pack, &objects, pack.len() - 20);

        assert_eq!(kept_by_ingest(&read), by_git, "{flags:?}");
        assert_eq!(by_git.len(), objects.len());
    }
}

#[test]
fn each_delta_a_pack_holds_names_its_base() {
    let git = history_with_deltas();
    let pack = git.pack(&["main", "v1"], &["--delta-base-offset"]);
    let read = ingest_all(&pack, &BTreeMap::new(), 8 << 20).unwrap();

    assert_eq!(
        read.objects.iter().filter(|o| o.base.is_some()).count(),
        Git::deltas_in(&pack)
    );
    assert!(Git::deltas_in(&pack) >= 4);
}

#[test]
fn reads_a_thin_pack_with_its_bases_given_and_names_each_base_outside_it_by_id() {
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
                .any(|o| o.base == Some(DeltaBase::Id(*id)))
        );
    }

    let mine: Objects = in_pack
        .iter()
        .map(|id| (*id, objects[id].clone()))
        .collect();

    assert_eq!(kept_by_ingest(&read).len(), mine.len());
    assert_eq!(kept_by_ingest(&read), kept_by_git_thin(&thin, &git));
}

fn kept_by_git_thin(thin: &[u8], git: &Git) -> Vec<Kept> {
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

    kept_by_git(&fixed, &git.objects(), thin.len() - 20)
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

type Handed = (ObjectId, ObjectType, Option<Vec<u8>>);

fn as_reader_gives(read: &IngestAll) -> Vec<Handed> {
    read.objects
        .iter()
        .map(|o| (o.id, o.content.kind(), o.content.data().map(<[u8]>::to_vec)))
        .collect()
}

fn reader_gives(read: &ReadAll) -> Vec<Handed> {
    read.order
        .iter()
        .map(|id| {
            let o = &read.objects[id];

            (
                *id,
                o.kind,
                (o.kind != ObjectType::Blob).then(|| o.data.clone()),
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

fn stored(data: &[u8]) -> Vec<u8> {
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::none());

    std::io::Write::write_all(&mut z, data).unwrap();
    z.finish().unwrap()
}

#[test]
fn a_delta_that_makes_its_own_base_is_an_object_twice_in_the_pack_as_git_index_pack_strict_says() {
    let base = b"hello".to_vec();
    let id = hash(ObjectType::Blob, &base);
    let delta = [5, 5, 0x90, 5];
    let (zb, zd) = (stored(&base), stored(&delta));
    let whole = Entry::Whole {
        id,
        kind: ObjectType::Blob,
        size: base.len(),
        z: &zb,
    };
    let on_itself = Entry::Delta {
        id,
        base: id,
        size: delta.len(),
        z: &zd,
    };
    let in_pack = write_pack(&[whole, on_itself], false);
    let thin = write_pack(&[on_itself], false);
    let outside: BTreeMap<_, _> = [(id, (ObjectType::Blob, base.clone()))].into();

    assert_eq!(
        ingest_all(&in_pack, &BTreeMap::new(), usize::MAX).err(),
        Some(IngestError::Duplicate(id))
    );
    assert_eq!(
        ingest_all(&thin, &outside, usize::MAX).err(),
        Some(IngestError::Duplicate(id))
    );
    assert_eq!(
        Git::new()
            .index_pack_strict(&in_pack)
            .map_err(|e| e.contains(&format!("The same object {id} appears twice"))),
        Err(true)
    );
}

#[test]
fn a_pack_that_holds_an_object_twice_is_refused_as_git_index_pack_strict_refuses_it() {
    let blob = b"twice".to_vec();
    let id = hash(ObjectType::Blob, &blob);
    let z = stored(&blob);
    let entry = Entry::Whole {
        id,
        kind: ObjectType::Blob,
        size: blob.len(),
        z: &z,
    };
    let pack = write_pack(&[entry, entry], false);

    assert_eq!(
        ingest_all(&pack, &BTreeMap::new(), usize::MAX).err(),
        Some(IngestError::Duplicate(id))
    );
    assert_eq!(
        Git::new()
            .index_pack_strict(&pack)
            .map_err(|e| e.contains(&format!("The same object {id} appears twice"))),
        Err(true)
    );
}
