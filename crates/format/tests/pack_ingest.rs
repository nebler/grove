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
    Entry, Git, IngestAll, NO_LIMITS, Objects, history_with_deltas, ingest_all, stream_all,
    write_pack,
};
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{DeltaBase, IngestError, Limits, Next, ReadError, Stream};
use grove_format::zlib::ZlibError;
use sha1::{Digest, Sha1};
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
fn a_blob_across_scratch_boundaries_matches_git_and_obeys_the_same_limit_with_or_without_caching() {
    let git = Git::new();
    let data: Vec<u8> = (0..65_537u32).map(|n| (n % 251) as u8).collect();
    let id = git.run_with(&data, &["hash-object", "-w", "--stdin"]);
    let pack = git.pack(&[&id], &[]);
    let expected = kept_by_git(&pack, &git.objects(), pack.len() - 20);

    for max_base_bytes in [0, 1 << 20] {
        let limits = Limits {
            max_base_bytes,
            max_object_bytes: 65_537,
            ..NO_LIMITS
        };
        let read = |limits, piece| stream_all(&pack, &BTreeMap::new(), limits, 8 << 20, piece);

        for piece in [17, pack.len()] {
            assert_eq!(kept_by_ingest(&read(limits, piece).unwrap()), expected);
        }

        let short = Limits {
            max_object_bytes: 65_536,
            ..limits
        };

        assert_eq!(
            read(short, 17).err(),
            Some(IngestError::Read(ReadError::ObjectTooLarge {
                offset: 12,
                size: 65_537,
                max: 65_536,
            }))
        );
    }
}

#[test]
fn a_tree_larger_than_one_mib_fed_in_small_pieces_keeps_the_body_and_id_git_reports() {
    let git = Git::new();
    let blob = git.run_with(b"shared", &["hash-object", "-w", "--stdin"]);
    let entries: String = (0..32_768)
        .map(|n| format!("100644 blob {blob}\tfile-{n:05}\n"))
        .collect();
    let tree = git.run_with(entries.as_bytes(), &["mktree"]);
    let objects = git.objects();
    let pack = git.pack(&[&tree], &["--window=0"]);
    let expected = kept_by_git(&pack, &objects, pack.len() - 20);
    let limits = Limits {
        max_base_bytes: 0,
        ..NO_LIMITS
    };

    assert_eq!(objects[&git.id(&tree)].1.len(), 38 * 32_768);
    for piece in [17, 32 << 10] {
        let read = stream_all(&pack, &BTreeMap::new(), limits, 8 << 20, piece).unwrap();

        assert_eq!(kept_by_ingest(&read), expected);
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
    let asked = read.asked.clone();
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

type Handed = (
    ObjectId,
    ObjectType,
    usize,
    Option<DeltaBase>,
    Option<Vec<u8>>,
);

fn handed(read: &IngestAll) -> Vec<Handed> {
    read.objects
        .iter()
        .map(|o| {
            (
                o.id,
                o.content.kind(),
                o.size,
                o.base,
                o.content.data().map(<[u8]>::to_vec),
            )
        })
        .collect()
}

fn git_packs(git: &Git) -> [Vec<u8>; 4] {
    [
        git.pack(&["main", "v1"], &["--window=0"]),
        git.pack(&["main", "v1"], &["--delta-base-offset"]),
        git.pack(&["main", "v1"], &[]),
        git.pack(&["main", "^main~1"], &["--thin"]),
    ]
}

const SMALL_CACHE: Limits = Limits {
    max_base_bytes: 16 << 10,
    ..NO_LIMITS
};

#[test]
fn hands_on_the_same_objects_in_the_same_order_whatever_the_budget_the_pieces_and_the_cache() {
    let git = history_with_deltas();
    let objects = git.objects();

    for pack in &git_packs(&git) {
        let whole = handed(&ingest_all(pack, &objects, usize::MAX).unwrap());

        for (budget, piece, limits) in [
            (0, usize::MAX, NO_LIMITS),
            (1, 1, NO_LIMITS),
            (4096, 1, SMALL_CACHE),
            (usize::MAX, 1, SMALL_CACHE),
            (usize::MAX, 4096, SMALL_CACHE),
            (usize::MAX, usize::MAX, SMALL_CACHE),
        ] {
            let read = stream_all(pack, &objects, limits, budget, piece).unwrap();

            assert_eq!(handed(&read), whole, "{budget} {piece} {limits:?}");
        }
    }
}

#[test]
fn a_pack_cut_anywhere_into_two_pieces_hands_on_what_it_does_whole() {
    let git = history_with_deltas();
    let objects = git.objects();
    let pack = git.pack(&["main~3"], &["--delta-base-offset"]);
    let whole = handed(&ingest_all(&pack, &objects, usize::MAX).unwrap());

    for cut in 0..=pack.len() {
        for limits in [NO_LIMITS, SMALL_CACHE] {
            let mut stream = Stream::new(limits);
            let mut stored = Vec::new();
            let mut objects_seen = Vec::new();

            for part in [&pack[..cut], &pack[cut..]] {
                let mut rest = part;

                loop {
                    let batch = stream.feed(rest, usize::MAX).unwrap();

                    stored.extend_from_slice(&rest[..batch.used]);
                    rest = &rest[batch.used..];
                    objects_seen.extend(batch.objects);

                    match batch.next {
                        Next::Read { at, len } => stream.read(&stored[at..at + len]).unwrap(),
                        Next::More if rest.is_empty() => break,
                        Next::More => {}
                        Next::NeedBase(_) | Next::Done(_) => panic!("{:?}", batch.next),
                    }
                }
            }

            loop {
                let batch = stream.finish(usize::MAX).unwrap();

                objects_seen.extend(batch.objects);

                match batch.next {
                    Next::Read { at, len } => stream.read(&stored[at..at + len]).unwrap(),
                    Next::Done(_) => break,
                    Next::More | Next::NeedBase(_) => panic!("{:?}", batch.next),
                }
            }

            let read = IngestAll {
                batches: Vec::new(),
                objects: objects_seen,
                asked: Vec::new(),
                counts: stream.counts(),
            };

            assert_eq!(handed(&read), whole, "cut at {cut}");
        }
    }
}

fn stored(data: &[u8]) -> Vec<u8> {
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::none());

    std::io::Write::write_all(&mut z, data).unwrap();
    z.finish().unwrap()
}

#[test]
fn a_delta_that_makes_its_own_base_is_an_object_twice_in_the_pack_and_git_index_pack_strict_refuses_it_too()
 {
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
    assert!(Git::new().index_pack_strict(&in_pack).is_err());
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
    let once = write_pack(&[entry], false);

    assert_eq!(
        ingest_all(&pack, &BTreeMap::new(), usize::MAX).err(),
        Some(IngestError::Duplicate(id))
    );
    assert_eq!(
        (
            Git::new().index_pack_strict(&once).is_ok(),
            Git::new().index_pack_strict(&pack).is_ok()
        ),
        (true, false)
    );
}

#[test]
fn a_stream_that_makes_more_than_its_size_and_then_breaks_is_refused_alike_however_it_is_cut() {
    let found = std::fs::read("tests/stream-cut-zlib.bin").unwrap();
    let body = &found[3..found.len() - 20];
    let pack = [body, &Sha1::digest(body)[..]].concat();
    let limits = Limits {
        max_pack_bytes: 12 << 10,
        max_object_bytes: 64 << 10,
        max_objects: 64,
        max_total_bytes: 1 << 20,
        max_base_bytes: 1 << 10,
    };
    let ended = |piece| {
        stream_all(&pack, &BTreeMap::new(), limits, usize::MAX, piece)
            .err()
            .unwrap()
    };
    let too_large = IngestError::Read(ReadError::Zlib {
        offset: 141,
        error: ZlibError::TooLarge { size: 65 },
    });

    assert_eq!([ended(usize::MAX), ended(1)], [too_large, too_large]);
}
