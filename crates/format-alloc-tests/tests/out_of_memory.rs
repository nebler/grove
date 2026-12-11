#![allow(
    clippy::unwrap_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation
)]

#[path = "../../format/tests/common/pack.rs"]
mod test_pack;

use grove_format::delta::{self, DeltaError};
use grove_format::fsck::{self, FsckError, Special};
use grove_format::object::{
    Commit, Entry, ObjectError, ObjectId, ObjectType, encode_commit, encode_tree, hash,
    parse_commit, parse_tree,
};
use grove_format::pack::{self, At, Batch, IngestError, Limits, Next, ReadError, Stream};
use grove_format::pktline::{self, Bound, Lines, PktError};
use grove_format::request::{self, AdvertisedRef, BodyError, Head, RequestError, Service};
use grove_format::walk::{
    Ask, Check, CheckStep, Found, IdMap, Limits as WalkLimits, Page, Plan, PlanStep, Reach, Read,
    Select, SelectStep, SpecialFound, WalkError,
};
use grove_format::zlib::{self, ZlibError, deflate};
use grove_format_alloc_tests::{Count, counting, refusing};
use test_pack::{Entry as PackEntry, write_pack};

const BASE_BYTES: usize = 16 << 20;

const NO_LIMITS: Limits = Limits {
    max_pack_bytes: usize::MAX,
    max_object_bytes: usize::MAX,
    max_objects: u32::MAX,
    max_total_bytes: u64::MAX,
    max_base_bytes: usize::MAX,
};

fn incompressible(len: usize) -> Vec<u8> {
    let mut seed = 1u64;

    (0..len)
        .map(|_| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 56) as u8
        })
        .collect()
}

fn delta_on_zeros(size: usize, with_blob: bool) -> (ObjectId, Vec<u8>) {
    let zeros = vec![0; size];
    let id = hash(ObjectType::Blob, &zeros);
    let delta = [&varint(size)[..], &[1, 1, b'x']].concat();
    let (blob_z, delta_z) = (deflate(&zeros).unwrap(), deflate(&delta).unwrap());
    let blob = PackEntry::Whole {
        id,
        kind: ObjectType::Blob,
        size,
        z: &blob_z,
    };
    let on_it = PackEntry::Delta {
        id: hash(ObjectType::Blob, b"x"),
        base: id,
        size: delta.len(),
        z: &delta_z,
    };
    let pack = if with_blob {
        write_pack(&[blob, on_it], true)
    } else {
        write_pack(&[on_it], false)
    };

    (id, pack)
}

fn varint(mut n: usize) -> Vec<u8> {
    let mut out = Vec::new();

    while n >= 0x80 {
        out.push((n & 0x7f) as u8 | 0x80);
        n >>= 7;
    }

    out.push(n as u8);
    out
}

#[test]
fn a_deltas_result_it_cannot_hold_is_out_of_memory() {
    let delta = [0, 0x80, 0x20, 1, b'x'];
    let made = refusing(1024, 0, || delta::apply(b"", &delta, usize::MAX));

    assert_eq!(made, Err(DeltaError::OutOfMemory { size: 4096 }));
}

#[test]
fn an_inflated_stream_it_cannot_hold_is_out_of_memory() {
    let z = deflate(&vec![0; 2 << 20]).unwrap();
    let inflated = refusing(1 << 20, 0, || zlib::inflate(&z, 2 << 20));

    assert_eq!(inflated, Err(ZlibError::OutOfMemory { size: 1 << 20 }));
}

#[test]
fn a_deflated_stream_it_cannot_hold_is_out_of_memory() {
    let data = vec![0; 4 << 20];
    let deflated = refusing(1 << 20, 0, || deflate(&data));

    assert_eq!(
        deflated,
        Err(ZlibError::OutOfMemory {
            size: (4 << 20) + 1024 + 256 + 13
        })
    );
}

#[test]
fn an_index_of_entries_it_cannot_hold_is_out_of_memory() {
    let z = deflate(b"").unwrap();
    let blob = PackEntry::Whole {
        id: hash(ObjectType::Blob, b""),
        kind: ObjectType::Blob,
        size: 0,
        z: &z,
    };
    let pack = write_pack(&vec![blob; 4000], true);
    let mut stream = Stream::new(NO_LIMITS);
    let fed = refusing(128 << 10, 0, || stream.feed(&pack, usize::MAX));

    assert_eq!(
        fed,
        Err(IngestError::Read(ReadError::OutOfMemory {
            size: 4000 * 64,
            at: None
        }))
    );
}

fn feed_and_finish(stream: &mut Stream, pack: &[u8]) -> Result<Next, IngestError> {
    let mut rest = pack;

    while !rest.is_empty() {
        let batch = stream.feed(rest, usize::MAX)?;

        rest = &rest[batch.used..];

        if let Next::Read { at, len } = batch.next {
            stream.read(&pack[at..at + len])?;
        }
    }

    finish(stream, pack)
}

fn finish(stream: &mut Stream, pack: &[u8]) -> Result<Next, IngestError> {
    loop {
        match stream.finish(usize::MAX)?.next {
            Next::Read { at, len } => stream.read(&pack[at..at + len])?,
            Next::More => {}
            next @ (Next::NeedBase(_) | Next::Done(_)) => return Ok(next),
        }
    }
}

fn ref_deltas(count: u32, distinct: bool) -> (ObjectId, Vec<u8>) {
    let delta = [5, 1, 1, b'x'];
    let z = deflate(&delta).unwrap();
    let base = |i: u32| {
        let mut id = [1; 20];

        id[..4].copy_from_slice(&i.to_be_bytes());

        if distinct {
            ObjectId(id)
        } else {
            hash(ObjectType::Blob, b"hello")
        }
    };
    let entries: Vec<PackEntry<'_>> = (0..count)
        .map(|i| PackEntry::Delta {
            id: hash(ObjectType::Blob, b"x"),
            base: base(i),
            size: delta.len(),
            z: &z,
        })
        .collect();

    (base(0), write_pack(&entries, false))
}

#[test]
fn deltas_left_to_the_end_it_cannot_hold_are_out_of_memory() {
    let (_, pack) = ref_deltas(40_000, true);
    let each = (pack.len() - 12 - 20) / 40_000;
    let mut stream = Stream::new(NO_LIMITS);
    let fed = refusing(128 << 10, 2, || stream.feed(&pack, usize::MAX));

    assert_eq!(
        fed,
        Err(IngestError::Read(ReadError::OutOfMemory {
            size: (16384 + 1) * 4,
            at: Some(At::Entry(12 + 16384 * each))
        }))
    );
}

#[test]
fn deltas_a_base_given_readies_it_cannot_hold_are_out_of_memory() {
    let (id, pack) = ref_deltas(40_000, false);
    let mut stream = Stream::new(NO_LIMITS);

    stream.feed(&pack, usize::MAX).unwrap();
    assert_eq!(finish(&mut stream, &pack), Ok(Next::NeedBase(id)));

    let given = refusing(128 << 10, 0, || {
        stream.give_base(ObjectType::Blob, b"hello")
    });

    assert_eq!(
        given,
        Err(IngestError::Read(ReadError::OutOfMemory {
            size: (16384 + 1) * 4,
            at: None
        }))
    );
}

#[test]
fn ids_lacked_it_cannot_hold_are_out_of_memory() {
    let (_, pack) = ref_deltas(5000, true);
    let mut stream = Stream::new(NO_LIMITS);

    stream.feed(&pack, usize::MAX).unwrap();

    let answered = refusing(128 << 10, 1, || {
        loop {
            match stream.finish(usize::MAX) {
                Ok(Batch {
                    next: Next::NeedBase(_),
                    ..
                }) => {
                    if let Err(error) = stream.no_base() {
                        return Some(error);
                    }
                }
                Ok(_) | Err(_) => return None,
            }
        }
    });
    let mut id = [1; 20];

    id[..4].copy_from_slice(&4096u32.to_be_bytes());
    assert_eq!(
        answered,
        Some(IngestError::Read(ReadError::OutOfMemory {
            size: 4097 * 20,
            at: Some(At::Base(ObjectId(id)))
        }))
    );
}

#[test]
fn a_body_it_cannot_hold_as_it_inflates_is_out_of_memory() {
    let size = 256 << 10;
    let (_, pack) = delta_on_zeros(size, true);
    let mut stream = Stream::new(NO_LIMITS);
    let fed = refusing(size, 0, || stream.feed(&pack, usize::MAX));

    assert_eq!(
        fed,
        Err(IngestError::Read(ReadError::OutOfMemory {
            size,
            at: Some(At::Entry(12))
        }))
    );
}

#[test]
fn a_copy_of_a_base_given_it_cannot_hold_is_out_of_memory() {
    let size = 256 << 10;
    let (id, pack) = delta_on_zeros(size, false);
    let mut stream = Stream::new(NO_LIMITS);
    let base = vec![0; size];

    stream.feed(&pack, usize::MAX).unwrap();
    assert_eq!(finish(&mut stream, &pack), Ok(Next::NeedBase(id)));

    let given = refusing(size, 0, || stream.give_base(ObjectType::Blob, &base));

    assert_eq!(given, Err(IngestError::OutOfMemory { size, id }));
}

fn read_whole(stream: &mut Stream, pack: &[u8], outside: &[u8]) -> Result<u32, IngestError> {
    let mut rest = pack;
    let answer = |stream: &mut Stream, next| match next {
        Next::Read { at, len } => stream.read(&pack[at..at + len]),
        Next::NeedBase(_) => stream.give_base(ObjectType::Blob, outside),
        Next::More | Next::Done(_) => Ok(()),
    };

    while !rest.is_empty() {
        let batch = stream.feed(rest, 1)?;

        rest = &rest[batch.used..];
        answer(stream, batch.next)?;
    }

    loop {
        let batch = stream.finish(1)?;

        if let Next::Done(count) = batch.next {
            return Ok(count);
        }

        answer(stream, batch.next)?;
    }
}

#[test]
fn a_stream_refused_any_allocation_it_makes_is_out_of_memory_from_then_on() {
    let base = incompressible(4096);
    let outside = b"outside".to_vec();
    let on = |base: &[u8], extra: &[u8]| {
        let delta = [
            varint(base.len()),
            varint(base.len() + extra.len()),
            vec![
                0x80 | 0x10 | 0x20,
                base.len() as u8,
                (base.len() >> 8) as u8,
            ],
            vec![extra.len() as u8],
            extra.to_vec(),
        ]
        .concat();
        let made = [base, extra].concat();

        (delta, made)
    };
    let (b_delta, b) = on(&base, b"b");
    let (c_delta, c) = on(&outside, b"c");
    let (d_delta, d) = on(&c, b"d");
    let zs: Vec<Vec<u8>> = [&base, &b_delta, &c_delta, &d_delta]
        .iter()
        .map(|data| deflate(data).unwrap())
        .collect();
    let delta = |id, base, size, z| PackEntry::Delta { id, base, size, z };
    let pack = write_pack(
        &[
            PackEntry::Whole {
                id: hash(ObjectType::Blob, &base),
                kind: ObjectType::Blob,
                size: base.len(),
                z: &zs[0],
            },
            delta(
                hash(ObjectType::Blob, &b),
                hash(ObjectType::Blob, &base),
                b_delta.len(),
                &zs[1],
            ),
            delta(
                hash(ObjectType::Blob, &c),
                hash(ObjectType::Blob, &outside),
                c_delta.len(),
                &zs[2],
            ),
            delta(
                hash(ObjectType::Blob, &d),
                hash(ObjectType::Blob, &c),
                d_delta.len(),
                &zs[3],
            ),
        ],
        true,
    );
    let no_cache = Limits {
        max_base_bytes: 0,
        ..NO_LIMITS
    };
    let mut refused = 0;

    for pass in 0.. {
        let mut stream = Stream::new(no_cache);

        match refusing(1, pass, || read_whole(&mut stream, &pack, &outside)) {
            Ok(count) => {
                assert_eq!(count, 4);
                break;
            }
            Err(
                e @ (IngestError::OutOfMemory { .. }
                | IngestError::Read(ReadError::OutOfMemory { .. })),
            ) => {
                refused += 1;
                assert_eq!(stream.finish(1), Err(e), "pass {pass}");
            }
            Err(e) => panic!("pass {pass}: {e}"),
        }
    }

    assert!(refused >= 20, "{refused} allocations refused in turn");
}

fn peak_fed_in_pieces(blobs: usize) -> usize {
    let data: Vec<Vec<u8>> = (0..blobs)
        .map(|i| {
            let mut b = incompressible(1 << 20);

            b[0] = i as u8;
            b[1] = (i >> 8) as u8;
            b
        })
        .collect();
    let zs: Vec<Vec<u8>> = data.iter().map(|b| deflate(b).unwrap()).collect();
    let entries: Vec<PackEntry<'_>> = data
        .iter()
        .zip(&zs)
        .map(|(b, z)| PackEntry::Whole {
            id: hash(ObjectType::Blob, b),
            kind: ObjectType::Blob,
            size: b.len(),
            z,
        })
        .collect();
    let pack = write_pack(&entries, true);
    let mut stream = Stream::new(Limits {
        max_base_bytes: BASE_BYTES,
        ..NO_LIMITS
    });
    let (count, peak) = counting(|| {
        for piece in pack.chunks(64 << 10) {
            let mut rest = piece;

            while !rest.is_empty() {
                let batch = stream.feed(rest, 8 << 20).unwrap();

                rest = &rest[batch.used..];
            }
        }

        stream.finish(8 << 20).unwrap().next
    });

    assert_eq!(count, Next::Done(blobs as u32));

    peak.peak
}

#[cfg(target_pointer_width = "64")]
#[test]
fn what_a_stream_holds_grows_with_its_index_alone_however_many_bytes_it_is_fed() {
    let (fewer, more) = (peak_fed_in_pieces(32), peak_fed_in_pieces(96));
    let index = (96 - 32) * (88 + size_of::<pack::Ingested>());

    assert!(
        fewer <= BASE_BYTES + (2 << 20),
        "{fewer} bytes at the peak of 32 MiB"
    );
    assert!(
        more <= fewer + index,
        "{more} bytes at the peak of 96 MiB against {fewer} of 32"
    );
}

#[test]
fn a_commits_parents_it_cannot_hold_are_out_of_memory() {
    let parent = format!("parent {}\n", ObjectId([1; 20]));
    let commit = format!("tree {}\n{}\n", ObjectId([2; 20]), parent.repeat(200));
    let parsed = refusing(1024, 0, || parse_commit(commit.as_bytes()).err());

    assert_eq!(parsed, Some(ObjectError::OutOfMemory));
}

#[test]
fn a_trees_entries_it_cannot_hold_are_out_of_memory() {
    let entry = [&b"100644 a\0"[..], &[1; 20]].concat();
    let tree = entry.repeat(200);
    let parsed = refusing(1024, 0, || parse_tree(&tree).err());

    assert_eq!(parsed, Some(ObjectError::OutOfMemory));
}

#[test]
fn pkt_lines_it_cannot_hold_are_out_of_memory() {
    let lines = b"0005a".repeat(200);
    let any = Bound {
        lines: usize::MAX,
        bytes: usize::MAX,
    };
    let read = refusing(1024, 0, || pktline::read(&lines, 0, any).err());

    assert_eq!(read, Some(PktError::OutOfMemory));
}

#[test]
fn a_pkt_line_to_write_it_cannot_hold_is_out_of_memory() {
    let data = vec![b'a'; 2000];
    let encoded = refusing(1024, 0, || pktline::encode(&data));

    assert_eq!(encoded, Err(PktError::OutOfMemory));
}

#[test]
fn a_tree_to_write_it_cannot_hold_is_out_of_memory() {
    let name = vec![b'a'; 2048];
    let long = [Entry {
        mode: b"100644",
        name: &name,
        id: ObjectId([1; 20]),
    }];
    let many = vec![
        Entry {
            mode: b"100644",
            name: b"a",
            id: ObjectId([1; 20]),
        };
        200
    ];

    for entries in [&long[..], &many] {
        let encoded = refusing(1024, 0, || encode_tree(entries));

        assert_eq!(encoded, Err(ObjectError::OutOfMemory), "{}", entries.len());
    }
}

#[test]
fn a_commit_to_write_it_cannot_hold_is_out_of_memory() {
    let message = vec![b'm'; 2048];
    let commit = Commit {
        tree: ObjectId([1; 20]),
        parents: vec![ObjectId([2; 20])],
        author: b"a <a> 1 +0000",
        committer: b"c <c> 1 +0000",
        message: &message,
    };
    let encoded = refusing(1024, 0, || encode_commit(&commit));

    assert_eq!(encoded, Err(ObjectError::OutOfMemory));
}

#[test]
fn an_objects_id_is_hashed_without_an_allocation() {
    let id = refusing(1, 0, || hash(ObjectType::Blob, b""));

    assert_eq!(id.to_hex(), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
}

#[test]
fn a_pkt_lines_length_is_written_without_an_allocation() {
    let encoded = refusing(1, 1, || pktline::encode(b"x"));

    assert_eq!(encoded, Ok(b"0005x".to_vec()));
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_stream_keeps_88_bytes_an_entry_8_more_for_a_delta_it_leaves_to_the_end_and_no_copy_of_the_pack()
 {
    const ENTRIES: u32 = 100_000;

    let (_, pack) = ref_deltas(ENTRIES, true);
    let mut stream = Stream::new(NO_LIMITS);
    let (fed, count) = counting(|| stream.feed(&pack, usize::MAX).map(|b| b.used));
    let bookkeeping = count.allocated - count.freed;

    assert_eq!(fed, Ok(pack.len()));
    assert!(
        bookkeeping <= (88 + 8) * ENTRIES as usize,
        "{} bytes an entry",
        bookkeeping as f64 / f64::from(ENTRIES)
    );
}

#[cfg(target_pointer_width = "64")]
#[test]
fn at_the_end_a_stream_keeps_at_most_136_bytes_an_entry_for_the_deltas_left_there() {
    const DELTAS: usize = 1000;

    let on_empty = [0, 1, 1, b'x'];
    let on_absent = [5, 1, 1, b'x'];
    let (z_empty, z_absent, z_blob) = (
        deflate(&on_empty).unwrap(),
        deflate(&on_absent).unwrap(),
        deflate(b"").unwrap(),
    );
    let empty = hash(ObjectType::Blob, b"");
    let absent = ObjectId([1; 20]);
    let delta = |base, z| PackEntry::Delta {
        id: hash(ObjectType::Blob, b"x"),
        base,
        size: 4,
        z,
    };
    let mut entries = vec![delta(empty, &z_empty[..]); DELTAS];

    entries.push(PackEntry::Whole {
        id: empty,
        kind: ObjectType::Blob,
        size: 0,
        z: &z_blob,
    });
    entries.push(delta(absent, &z_absent[..]));

    let pack = write_pack(&entries, false);
    let no_cache = Limits {
        max_base_bytes: 0,
        ..NO_LIMITS
    };
    let mut stream = Stream::new(no_cache);
    let (asked, count) = counting(|| feed_and_finish(&mut stream, &pack));
    let bookkeeping = count.allocated - count.freed;

    assert_eq!(asked, Ok(Next::NeedBase(absent)));
    assert!(
        bookkeeping <= 136 * entries.len(),
        "{} bytes for {} entries",
        bookkeeping,
        entries.len()
    );
}

#[test]
fn a_stream_reports_the_body_of_a_base_it_keeps_until_its_delta_is_read() {
    let base = vec![0; 1 << 20];
    let (id, pack) = delta_on_zeros(base.len(), false);
    let mut stream = Stream::new(NO_LIMITS);

    stream.feed(&pack, usize::MAX).unwrap();
    assert_eq!(finish(&mut stream, &pack), Ok(Next::NeedBase(id)));

    let before = stream.bytes().unwrap();

    stream.give_base(ObjectType::Blob, &base).unwrap();

    let with_base = stream.bytes().unwrap();

    assert!(with_base >= before + base.len(), "{before} to {with_base}");
    assert_eq!(finish(&mut stream, &pack), Ok(Next::Done(1)));
    assert_eq!(stream.bytes(), Some(0));
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_stream_of_one_delta_keeps_88_bytes_for_it_16_to_leave_it_32_at_the_end_and_80_for_what_it_lacks()
 {
    let (base, pack) = ref_deltas(1, true);
    let mut stream = Stream::new(NO_LIMITS);
    let (fed, feeding) = counting(|| stream.feed(&pack, usize::MAX).map(|b| b.next));
    let (asked, finishing) = counting(|| stream.finish(usize::MAX).map(|b| b.next));

    assert_eq!(
        (fed, feeding.allocated - feeding.freed),
        (Ok(Next::More), 88 + 16)
    );
    assert_eq!(
        (asked, finishing.allocated - finishing.freed),
        (Ok(Next::NeedBase(base)), 32)
    );

    let (answer, noted) = counting(|| stream.no_base());

    assert_eq!(answer, Ok(()));
    assert_eq!((noted.allocated, noted.freed), (80, 0));
}

fn tree_of_candidates(pairs: usize) -> Vec<u8> {
    (0..pairs)
        .flat_map(|i| {
            let name = format!("a{i:05}");

            [name.clone(), format!("{name}!")]
        })
        .flat_map(|name| [b"100644 ", name.as_bytes(), b"\0", &[1; 20]].concat())
        .collect()
}

#[test]
fn names_a_trees_check_cannot_hold_are_out_of_memory() {
    let tree = tree_of_candidates(8192);

    assert_eq!(fsck::check(ObjectType::Tree, &tree), Ok(()));

    let checked = refusing(64 << 10, 0, || fsck::check(ObjectType::Tree, &tree));

    assert_eq!(checked, Err(FsckError::OutOfMemory));
}

fn tree_of(names: impl Iterator<Item = String>) -> Vec<u8> {
    names
        .flat_map(|name| [b"100644 ", name.as_bytes(), b"\0", &[1; 20]].concat())
        .collect()
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_trees_check_allocates_at_most_16_bytes_for_each_entry_but_the_last() {
    const ENTRIES: usize = 20_000;

    let alternating = tree_of_candidates(ENTRIES / 2);
    let chained = tree_of((0..1000).map(|i| format!("a{}", "!".repeat(i))));
    let plain = tree_of((0..ENTRIES).map(|i| format!("a{i:05}")));
    let [alternating, chained, plain] =
        [alternating, chained, plain].map(|tree| counting(|| fsck::check(ObjectType::Tree, &tree)));

    assert_eq!(alternating.0, Ok(()));
    assert!(
        alternating.1.allocated <= 16 * (ENTRIES - 1),
        "{:?}",
        alternating.1
    );
    assert_eq!(alternating.1.freed, alternating.1.allocated);
    assert_eq!(
        chained,
        (
            Ok(()),
            Count {
                allocated: 16 * 999,
                freed: 16 * 999,
                peak: 16 * 999
            }
        )
    );
    assert_eq!(
        plain,
        (
            Ok(()),
            Count {
                allocated: 0,
                freed: 0,
                peak: 0
            }
        )
    );
}

#[test]
fn a_commits_and_a_tags_check_allocate_nothing() {
    let who = "t <t@t> 0 +0000";
    let commit = format!(
        "tree {}\nauthor {who}\ncommitter {who}\n\nm\n",
        ObjectId([1; 20])
    );
    let tag = format!(
        "object {}\ntype commit\ntag v1\ntagger {who}\n\nt\n",
        ObjectId([1; 20])
    );
    let checked = refusing(1, 0, || {
        [
            fsck::check(ObjectType::Commit, commit.as_bytes()),
            fsck::check(ObjectType::Tag, tag.as_bytes()),
        ]
    });

    assert_eq!(checked, [Ok(()), Ok(())]);
}

#[test]
fn a_gitmodules_value_it_cannot_hold_is_out_of_memory() {
    let blob = [
        &b"[submodule \"x\"]\n\turl = "[..],
        &vec![b'a'; 128 << 10],
        b"\n",
    ]
    .concat();

    assert_eq!(fsck::check_special(Special::Gitmodules, &blob), Ok(()));

    let checked = refusing(64 << 10, 0, || {
        fsck::check_special(Special::Gitmodules, &blob)
    });

    assert_eq!(checked, Err(FsckError::OutOfMemory));
}

#[test]
fn a_gitmodules_value_no_check_reads_is_read_without_an_allocation() {
    let value = vec![b'a'; 256 << 10];

    for key in [&b"[core]\n\turl = "[..], b"[submodule \"x\"]\n\tunused = "] {
        let blob = [key, &value, b"\n"].concat();
        let checked = refusing(1, 0, || fsck::check_special(Special::Gitmodules, &blob));

        assert_eq!(checked, Ok(()));
    }
}

#[test]
fn a_gitmodules_with_0xff_is_read_twice_in_the_memory_of_one_reading() {
    let blob = |last: u8| {
        [
            &b"[submodule \"x\"]\n\turl = "[..],
            &vec![b'a'; 128 << 10],
            &[last, b'\n'],
        ]
        .concat()
    };
    let [(twice, twice_count), (once, once_count)] =
        [blob(0xff), blob(b'b')].map(|b| counting(|| fsck::check_special(Special::Gitmodules, &b)));

    assert_eq!((twice, once), (Ok(()), Ok(())));
    assert_eq!(twice_count, once_count);
}

fn pkt_lines(lines: &[Vec<u8>]) -> Vec<u8> {
    let mut buf: Vec<u8> = lines
        .iter()
        .flat_map(|l| pktline::encode(l).unwrap())
        .collect();

    buf.extend_from_slice(pktline::FLUSH);
    buf
}

fn read_lines(buf: &[u8]) -> Lines<'_> {
    pktline::read(
        buf,
        0,
        Bound {
            lines: usize::MAX,
            bytes: usize::MAX,
        },
    )
    .unwrap()
}

#[test]
fn commands_it_cannot_hold_are_out_of_memory() {
    let command = format!("{} {} refs/heads/a\n", ObjectId::ZERO, ObjectId([1; 20]));
    let buf = pkt_lines(&vec![command.into_bytes(); 2000]);
    let lines = read_lines(&buf);

    assert_eq!(request::push_commands(&lines).map(|c| c.len()), Ok(2000));

    let read = refusing(64 << 10, 0, || {
        request::push_commands(&lines).map(|c| c.len())
    });

    assert_eq!(read, Err(RequestError::OutOfMemory));
}

#[test]
fn wants_haves_and_prefixes_it_cannot_hold_are_out_of_memory() {
    let id = ObjectId([1; 20]);
    let request = |args: &dyn Fn(usize) -> String, command: &str| {
        let mut lines = vec![format!("command={command}\n").into_bytes(), Vec::new()];

        lines.extend((0..8192).map(|i| args(i).into_bytes()));
        lines
    };
    let wants = request(&|_| format!("want {id}\n"), "fetch");
    let haves = request(&|_| format!("have {id}\n"), "fetch");
    let prefixes = request(&|i| format!("ref-prefix refs/heads/{i}\n"), "ls-refs");

    for lines in [wants, haves, prefixes] {
        let mut buf = pktline::encode(&lines[0]).unwrap();

        buf.extend_from_slice(pktline::DELIM);
        buf.extend(pkt_lines(&lines[2..]));

        let lines = read_lines(&buf);

        assert!(request::v2(&lines).is_ok());

        let read = refusing(64 << 10, 0, || request::v2(&lines).err());

        assert_eq!(read, Some(RequestError::OutOfMemory));
    }
}

#[test]
fn a_v1_fetchs_wants_it_cannot_hold_are_out_of_memory() {
    let want = format!("want {}\n", ObjectId([1; 20]));
    let buf = pkt_lines(&vec![want.into_bytes(); 8192]);
    let wants = read_lines(&buf);
    let done = pkt_lines(&[b"done\n".to_vec()]);
    let negotiation = read_lines(&done);

    assert!(request::v1(&wants, &negotiation).is_ok());

    let read = refusing(64 << 10, 0, || request::v1(&wants, &negotiation).err());

    assert_eq!(read, Some(RequestError::OutOfMemory));
}

#[test]
fn a_blob_larger_than_the_cache_keeps_is_hashed_as_it_inflates_and_neither_it_nor_its_stream_is_held()
 {
    let data = vec![0; 32 << 20];
    let z = deflate(&data).unwrap();
    let id = hash(ObjectType::Blob, &data);
    let pack = write_pack(
        &[PackEntry::Whole {
            id,
            kind: ObjectType::Blob,
            size: data.len(),
            z: &z,
        }],
        true,
    );
    let limits = Limits {
        max_base_bytes: BASE_BYTES,
        ..NO_LIMITS
    };
    let mut stream = Stream::new(limits);
    let (batch, count) = counting(|| stream.feed(&pack, usize::MAX).unwrap());
    let [object] = &batch.objects[..] else {
        panic!("expected one blob")
    };

    assert_eq!(
        (
            object.id,
            object.size,
            object.entry.clone(),
            &object.content
        ),
        (id, data.len(), 12..pack.len() - 20, &pack::Content::Blob)
    );
    assert!(count.peak < 128 << 10, "{count:?}");
}

#[test]
fn a_whole_commits_body_is_allocated_once_and_once_more_for_the_cache_that_keeps_it() {
    let data = incompressible(1 << 20);
    let z = deflate(&data).unwrap();
    let id = hash(ObjectType::Commit, &data);
    let pack = write_pack(
        &[PackEntry::Whole {
            id,
            kind: ObjectType::Commit,
            size: data.len(),
            z: &z,
        }],
        true,
    );
    let no_cache = Limits {
        max_base_bytes: 0,
        ..NO_LIMITS
    };
    let feed = |limits, allocations| {
        let mut stream = Stream::new(limits);

        refusing(data.len(), allocations, || stream.feed(&pack, usize::MAX))
            .map(|mut b| b.objects.remove(0).content)
    };

    assert_eq!(feed(no_cache, 1), Ok(pack::Content::Commit(data.clone())));
    assert_eq!(
        feed(NO_LIMITS, 1),
        Err(IngestError::OutOfMemory {
            size: data.len(),
            id
        })
    );
    assert_eq!(feed(NO_LIMITS, 2), Ok(pack::Content::Commit(data)));
}

#[test]
fn a_batch_it_cannot_hold_is_out_of_memory() {
    let z = deflate(b"").unwrap();
    let blob = PackEntry::Whole {
        id: hash(ObjectType::Blob, b""),
        kind: ObjectType::Blob,
        size: 0,
        z: &z,
    };
    let pack = write_pack(&vec![blob; 20_000], true);
    let mut stream = Stream::new(NO_LIMITS);
    let fed = refusing(128 << 10, 2, || stream.feed(&pack, usize::MAX));

    assert!(
        matches!(fed, Err(IngestError::OutOfMemory { id, .. }) if id == hash(ObjectType::Blob, b"")),
        "{fed:?}"
    );
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_batch_holds_at_most_its_budget_and_one_object_beside_the_stream() {
    let blobs: Vec<Vec<u8>> = (0..16)
        .map(|i| {
            let mut b = incompressible(64 << 10);

            b[0] = i;
            b
        })
        .collect();
    let streams: Vec<Vec<u8>> = blobs.iter().map(|b| deflate(b).unwrap()).collect();
    let entries: Vec<PackEntry<'_>> = blobs
        .iter()
        .zip(&streams)
        .map(|(b, z)| PackEntry::Whole {
            id: hash(ObjectType::Commit, b),
            kind: ObjectType::Commit,
            size: b.len(),
            z,
        })
        .collect();
    let pack = write_pack(&entries, true);
    let one = 64 << 10;
    let budget = (size_of::<pack::Ingested>() + one) * 7 / 2;
    let mut stream = Stream::new(Limits {
        max_base_bytes: 0,
        ..NO_LIMITS
    });
    let mut rest = &pack[..];
    let mut batches = 0;

    while !rest.is_empty() {
        let (batch, count) = counting(|| stream.feed(rest, budget).unwrap());
        let bytes: usize = batch.objects.iter().map(|o| o.bytes().unwrap()).sum();
        let held = count.allocated.saturating_sub(count.freed);

        rest = &rest[batch.used..];
        batches += 1;
        assert!(bytes <= budget, "a batch of {bytes} bytes");
        assert!(
            held <= budget + one + 4 * size_of::<pack::Ingested>(),
            "{held} bytes held"
        );
    }

    assert_eq!(batches, 5);
    assert_eq!(stream.finish(budget).map(|b| b.next), Ok(Next::Done(16)));
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_deltas_instructions_are_held_while_it_is_applied_and_not_counted_in_its_bytes() {
    let base = incompressible(64 << 10);
    let mut delta = [varint(base.len()), varint(1 << 20)].concat();
    let mut made = Vec::new();

    for i in 0..(1usize << 20) {
        let at = (i * 7 + 1) % base.len();

        delta.extend([0x80 | 0x01 | 0x02 | 0x10, at as u8, (at >> 8) as u8, 1]);
        made.push(base[at]);
    }

    let (base_z, delta_z) = (deflate(&base).unwrap(), deflate(&delta).unwrap());
    let pack = write_pack(
        &[
            PackEntry::Whole {
                id: hash(ObjectType::Blob, &base),
                kind: ObjectType::Blob,
                size: base.len(),
                z: &base_z,
            },
            PackEntry::Delta {
                id: hash(ObjectType::Blob, &made),
                base: hash(ObjectType::Blob, &base),
                size: delta.len(),
                z: &delta_z,
            },
        ],
        false,
    );
    let mut stream = Stream::new(NO_LIMITS);

    let first = stream.feed(&pack, 0).unwrap();

    assert_eq!(first.objects.len(), 1);
    assert_eq!(
        stream.feed(&pack[first.used..], 0).map(|b| b.used),
        Ok(pack.len() - first.used)
    );

    let (objects, count) = counting(|| {
        let mut objects = Vec::new();

        loop {
            let batch = stream.finish(0).unwrap();

            objects.extend(batch.objects);

            match batch.next {
                Next::Read { at, len } => stream.read(&pack[at..at + len]).unwrap(),
                Next::Done(_) => break objects,
                Next::More | Next::NeedBase(_) => {}
            }
        }
    });
    let [o] = &objects[..] else {
        panic!("{} objects", objects.len())
    };
    let flate2 = 128 << 10;
    let counted = o.bytes().unwrap();

    assert_eq!(o.id, hash(ObjectType::Blob, &made));
    assert!(
        count.peak >= delta.len() + made.len() && count.peak > counted,
        "{} held at most, {counted} counted",
        count.peak
    );
    assert!(
        count.peak <= made.len() + delta.len() + flate2,
        "{} held at most, {counted} counted",
        count.peak
    );
}

#[test]
fn a_stream_frees_what_it_holds_on_the_call_that_ends_it_done_or_refused() {
    let data = incompressible(256 << 10);
    let z = deflate(&data).unwrap();
    let blob = PackEntry::Whole {
        id: hash(ObjectType::Blob, &data),
        kind: ObjectType::Blob,
        size: data.len(),
        z: &z,
    };
    let delta = [5, 1, 1, b'x'];
    let delta_z = deflate(&delta).unwrap();
    let absent = PackEntry::Delta {
        id: hash(ObjectType::Blob, b"x"),
        base: ObjectId([1; 20]),
        size: delta.len(),
        z: &delta_z,
    };

    for (entries, end) in [
        (vec![blob], Ok(1)),
        (
            vec![blob, absent],
            Err(IngestError::Read(ReadError::MissingBase(ObjectId([1; 20])))),
        ),
    ] {
        let pack = write_pack(&entries, false);
        let mut stream = Stream::new(NO_LIMITS);

        assert_eq!(
            stream.feed(&pack, usize::MAX).map(|b| b.used),
            Ok(pack.len())
        );

        let held = stream.bytes().unwrap();
        let (last, count) = counting(|| {
            loop {
                match stream.finish(0) {
                    Ok(Batch {
                        next: Next::Done(n),
                        ..
                    }) => break Ok(n),
                    Ok(Batch {
                        next: Next::NeedBase(_),
                        ..
                    }) => stream.no_base().unwrap(),
                    Ok(_) => {}
                    Err(error) => break Err(error),
                }
            }
        });

        assert_eq!(last, end);
        assert!(held > 0 && count.freed >= held, "{count:?}, {held} held");
        assert_eq!(stream.bytes(), Some(0));
    }
}

#[test]
fn a_walk_reads_a_commits_parents_within_its_limit() {
    let max_bytes = 4096;
    let parents = format!("parent {}\n", ObjectId([1; 20])).repeat(10_000);
    let commit = format!("tree {}\n{parents}\n", ObjectId([2; 20]));
    let tip = ObjectId([3; 20]);
    let mut reach = Reach::everything(WalkLimits { max_bytes });

    reach.tips(&[tip]).unwrap();
    assert!(matches!(reach.step(400), Ok(Ask::Look(_))));

    let (answer, count) =
        counting(|| reach.answer(tip, Found::Body(Read::Commit, commit.as_bytes())));

    assert_eq!(answer, Err(WalkError::TooLarge { max: max_bytes }));
    assert!(count.allocated - count.freed <= max_bytes, "{count:?}");
    assert!(count.peak <= 2 * max_bytes, "{count:?}");
    assert!(reach.bytes() <= max_bytes, "{}", reach.bytes());
    assert_eq!(reach.step(400), Err(WalkError::Broken));
}

#[test]
fn a_walk_near_its_limit_grows_a_vector_at_most_once_more_before_it_is_refused() {
    let max_bytes = 64 * 1024;
    let parents = format!("parent {}\n", ObjectId([1; 20])).repeat(10_000);
    let commit = format!("tree {}\n{parents}\n", ObjectId([2; 20]));
    let tip = ObjectId([3; 20]);
    let mut reach = Reach::everything(WalkLimits { max_bytes });

    reach.tips(&[tip]).unwrap();
    assert!(matches!(reach.step(400), Ok(Ask::Look(_))));

    let (answer, count) =
        counting(|| reach.answer(tip, Found::Body(Read::Commit, commit.as_bytes())));

    assert_eq!(answer, Err(WalkError::TooLarge { max: max_bytes }));
    assert!(count.allocated <= 3 * max_bytes, "{count:?}");
}

fn spread(n: u64) -> ObjectId {
    hash(ObjectType::Blob, &n.to_le_bytes())
}

#[test]
fn an_insert_refused_memory_at_any_allocation_keeps_the_ids_the_map_held() {
    let before: Vec<Vec<ObjectId>> = vec![(0..100).map(spread).collect()];
    let batch: Vec<ObjectId> = (5000..5300).map(spread).collect();
    let held: Vec<(ObjectId, u32)> = {
        let mut map = IdMap::new(WalkLimits {
            max_bytes: usize::MAX,
        });

        for b in &before {
            map.insert(b).unwrap();
        }

        map.iter().collect()
    };
    let mut refused = 0;

    for pass in 0.. {
        let mut map = IdMap::new(WalkLimits {
            max_bytes: usize::MAX,
        });

        for b in &before {
            map.insert(b).unwrap();
        }

        let inserted = refusing(1, pass, || map.insert(&batch).map(<[ObjectId]>::len));

        match inserted {
            Ok(n) => {
                assert_eq!(n, 300);
                break;
            }
            Err(e) => {
                assert!(matches!(e, WalkError::OutOfMemory { .. }), "{pass}: {e:?}");
                assert_eq!(map.iter().collect::<Vec<_>>(), held, "{pass}");
                assert_eq!(map.insert(&batch).unwrap().len(), 300, "{pass}");
                refused += 1;
            }
        }
    }

    assert_eq!(refused, 5);
}

#[test]
fn a_refused_insert_whose_batch_cannot_have_its_room_back_holds_fewer_bytes_and_every_id() {
    let max_bytes = 20_000;
    let mut map = IdMap::new(WalkLimits { max_bytes });
    let few: Vec<ObjectId> = (0..100).map(spread).collect();
    let many: Vec<ObjectId> = (1000..1400).map(spread).collect();

    map.insert(&few).unwrap();

    let held: Vec<(ObjectId, u32)> = map.iter().collect();
    let before = map.bytes();

    assert_eq!(
        refusing(1, 1, || map.insert(&many).map(<[ObjectId]>::len)),
        Err(WalkError::TooLarge { max: max_bytes })
    );
    assert_eq!(map.bytes(), before - 100 * 24);
    assert_eq!(map.iter().collect::<Vec<_>>(), held);
}

#[test]
fn a_bodys_lines_and_what_they_ask_that_it_cannot_hold_are_out_of_memory() {
    let any = Bound {
        lines: usize::MAX,
        bytes: usize::MAX,
    };
    let command = format!("{} {} refs/heads/a\n", ObjectId::ZERO, ObjectId([1; 20]));
    let push = pkt_lines(&vec![command.into_bytes(); 4000]);
    let want = format!("want {}\n", ObjectId([1; 20]));
    let v1 = [
        pkt_lines(&vec![want.clone().into_bytes(); 8192]),
        pkt_lines(&[b"done\n".to_vec()]),
    ]
    .concat();
    let mut v2 = pktline::encode(b"command=fetch\n").unwrap();

    v2.extend_from_slice(pktline::DELIM);
    v2.extend(pkt_lines(&vec![want.into_bytes(); 8192]));

    assert!(request::read_push(&push, any).is_ok());
    assert!(request::read_v1(&v1, any).is_ok());
    assert!(request::read_v2(&v2, any).is_ok());

    let lines = [
        refusing(64 << 10, 0, || {
            request::read_push(&push, any).err().map(|r| r.error)
        }),
        refusing(64 << 10, 0, || {
            request::read_v1(&v1, any).err().map(|r| r.error)
        }),
        refusing(64 << 10, 0, || {
            request::read_v2(&v2, any).err().map(|r| r.error)
        }),
    ];
    let asked = [
        refusing(64 << 10, 1, || {
            request::read_push(&push, any).err().map(|r| r.error)
        }),
        refusing(64 << 10, 2, || {
            request::read_v1(&v1, any).err().map(|r| r.error)
        }),
        refusing(64 << 10, 3, || {
            request::read_v2(&v2, any).err().map(|r| r.error)
        }),
    ];

    assert_eq!(lines, [Some(BodyError::Pkt(PktError::OutOfMemory)); 3]);
    assert_eq!(
        asked,
        [Some(BodyError::Request(RequestError::OutOfMemory)); 3]
    );
}

#[test]
fn an_advertisement_reserves_its_exact_length_or_reports_out_of_memory() {
    let names: Vec<String> = (0..2000)
        .map(|i| format!("refs/heads/branch-{i:04}"))
        .collect();
    let refs: Vec<AdvertisedRef<'_>> = names
        .iter()
        .map(|name| AdvertisedRef {
            name: name.as_bytes(),
            id: ObjectId([1; 20]),
            peeled: None,
        })
        .collect();
    let head = Head {
        target: b"refs/heads/main",
        id: None,
    };
    let (written, count) =
        counting(|| request::advertisement(Service::UploadPack, &refs, head, false));

    assert_eq!(
        written.as_ref().map(|out| (out.len(), out.capacity())),
        Ok((136_118, 136_118))
    );
    assert_eq!(count.allocated, 136_118);
    assert_eq!(
        refusing(64 << 10, 0, || request::advertisement(
            Service::UploadPack,
            &refs,
            head,
            false
        )
        .err()),
        Some(PktError::OutOfMemory)
    );
}

#[test]
fn side_band_packets_it_cannot_hold_are_out_of_memory() {
    let data = vec![7; 1 << 20];

    assert_eq!(
        refusing(1 << 20, 0, || pktline::sideband_packets(
            1,
            &data,
            pktline::MAX_PACKET
        )
        .err()),
        Some(PktError::OutOfMemory)
    );
}

fn wide(files: u64) -> Vec<u8> {
    let names: Vec<String> = (0..files).map(|n| format!("f{n:05}")).collect();
    let ids: Vec<ObjectId> = (0..files).map(spread).collect();
    let mut entries: Vec<Entry<'_>> = names
        .iter()
        .zip(&ids)
        .map(|(name, &id)| Entry {
            mode: b"100644",
            name: name.as_bytes(),
            id,
        })
        .collect();

    entries.push(Entry {
        mode: b"100644",
        name: b".gitmodules",
        id: ObjectId([9; 20]),
    });
    entries.push(Entry {
        mode: b"40000",
        name: b"dir",
        id: ObjectId([8; 20]),
    });

    encode_tree(&entries).unwrap()
}

fn check_of_tree() -> Check {
    let mut check = Check::new(WalkLimits {
        max_bytes: usize::MAX,
    });

    check.root(ObjectId([3; 20]), None).unwrap();
    assert!(matches!(check.step(400), Ok(CheckStep::Look(_))));
    check
}

fn out_of_memory(e: WalkError) -> bool {
    matches!(
        e,
        WalkError::OutOfMemory { .. }
            | WalkError::Unchecked {
                error: FsckError::OutOfMemory,
                ..
            }
    )
}

fn refused_in_turn(
    at_least: usize,
    setup: impl Fn() -> Check,
    call: impl Fn(&mut Check) -> Result<(), WalkError>,
) -> usize {
    for pass in 0.. {
        let mut check = setup();

        match refusing(at_least, pass, || call(&mut check)) {
            Ok(()) => return pass,
            Err(e) if out_of_memory(e) => {
                assert_eq!(check.step(400), Err(WalkError::Broken), "{e}");
            }
            Err(e) => panic!("pass {pass}: {e}"),
        }
    }

    unreachable!()
}

#[test]
fn a_check_reads_a_trees_names_within_its_limit() {
    let max_bytes = 4096;
    let body = wide(10_000);
    let tip = ObjectId([3; 20]);
    let mut check = Check::new(WalkLimits { max_bytes });

    check.root(tip, None).unwrap();
    assert!(matches!(check.step(400), Ok(CheckStep::Look(_))));

    let (answer, count) = counting(|| check.answer(tip, Found::Body(Read::Tree, &body)));

    assert_eq!(answer, Err(WalkError::TooLarge { max: max_bytes }));
    assert!(count.allocated - count.freed <= max_bytes, "{count:?}");
    assert!(count.peak <= 2 * max_bytes, "{count:?}");
    assert!(check.bytes() <= max_bytes, "{}", check.bytes());
    assert_eq!(check.step(400), Err(WalkError::Broken));
}

fn kept_names(files: u32) -> Vec<u8> {
    let names: Vec<String> = (0..files).map(|n| format!("a.{n:05}")).collect();
    let mut entries = vec![Entry {
        mode: b"100644",
        name: b"a",
        id: ObjectId([7; 20]),
    }];

    entries.extend(names.iter().map(|name| Entry {
        mode: b"100644",
        name: name.as_bytes(),
        id: ObjectId([7; 20]),
    }));

    encode_tree(&entries).unwrap()
}

#[test]
fn a_check_holds_the_object_checks_scratch_within_its_limit() {
    let max_bytes = 4096;
    let body = kept_names(20_000);
    let tip = ObjectId([3; 20]);
    let mut check = Check::new(WalkLimits { max_bytes });

    check.root(tip, None).unwrap();
    assert!(matches!(check.step(400), Ok(CheckStep::Look(_))));

    let (answer, count) = counting(|| check.answer(tip, Found::Body(Read::Tree, &body)));

    assert_eq!(answer, Err(WalkError::TooLarge { max: max_bytes }));
    assert!(count.peak <= 2 * max_bytes, "{count:?}");
    assert!(check.bytes() <= max_bytes, "{}", check.bytes());
    assert_eq!(check.step(400), Err(WalkError::Broken));

    let mut check = Check::new(WalkLimits {
        max_bytes: 64 << 20,
    });

    check.root(tip, None).unwrap();
    assert!(matches!(check.step(400), Ok(CheckStep::Look(_))));
    assert_eq!(check.answer(tip, Found::Body(Read::Tree, &body)), Ok(()));
}

#[test]
fn an_answer_refused_memory_at_any_allocation_is_out_of_memory() {
    let body = wide(3000);
    let tip = ObjectId([3; 20]);
    let refused = refused_in_turn(1, check_of_tree, |check| {
        check.answer(tip, Found::Body(Read::Tree, &body))
    });

    assert!(refused >= 8, "{refused}");
}

fn check_with_no_root() -> Check {
    Check::new(WalkLimits {
        max_bytes: usize::MAX,
    })
}

#[test]
fn an_offer_refused_memory_at_any_allocation_is_out_of_memory() {
    let body = wide(3000);
    let tip = ObjectId([3; 20]);
    let refused = refused_in_turn(1, check_with_no_root, |check| {
        check.offer(tip, Read::Tree, &body)
    });

    assert!(refused >= 8, "{refused}");
}

#[test]
fn a_step_that_reaches_an_offered_tree_refused_memory_at_any_allocation_is_out_of_memory() {
    let body = wide(3000);
    let tip = ObjectId([3; 20]);
    let offered = || {
        let mut check = check_with_no_root();

        check.offer(tip, Read::Tree, &body).unwrap();
        check.root(tip, None).unwrap();
        check
    };
    let refused = refused_in_turn(1, offered, |check| check.step(4000).map(|_| ()));

    assert!(refused >= 4, "{refused}");
}

fn ready_to_settle(whole: bool) -> Check {
    let mut check = check_of_tree();
    let body = wide(3000);
    let empty = encode_tree(&[]).unwrap();
    let mut left = 3002;

    check
        .answer(ObjectId([3; 20]), Found::Body(Read::Tree, &body))
        .unwrap();

    while left > 0 {
        let ids = match check.step(400) {
            Ok(CheckStep::Look(ids)) => ids.to_vec(),
            other => panic!("{other:?}, with names left"),
        };

        for id in ids {
            let found = match id.0[0] {
                8 => Found::Body(Read::Tree, &empty),
                9 if !whole => Found::Missing,
                _ => Found::Unread(ObjectType::Blob),
            };

            check.answer(id, found).unwrap();
            left -= 1;
        }
    }

    if whole {
        assert!(matches!(check.step(400), Ok(CheckStep::Special(_))));
        check
            .special(
                ObjectId([9; 20]),
                Special::Gitmodules,
                SpecialFound::Kept(None),
            )
            .unwrap();
    }

    check
}

#[test]
fn a_step_refused_memory_at_any_allocation_is_out_of_memory() {
    let body = wide(3000);
    let handing = refused_in_turn(
        1,
        || {
            let mut check = check_of_tree();

            check
                .answer(ObjectId([3; 20]), Found::Body(Read::Tree, &body))
                .unwrap();
            check
        },
        |check| check.step(400).map(drop),
    );
    let settle = |check: &mut Check| match check.step(400)? {
        CheckStep::Settled(_) => Ok(()),
        CheckStep::Look(_) | CheckStep::Wait | CheckStep::Special(_) => {
            panic!("a step that did not settle")
        }
    };
    let refused = refused_in_turn(1, || ready_to_settle(false), settle);
    let whole = refused_in_turn(1, || ready_to_settle(true), settle);

    assert!(handing >= 1, "{handing}");
    assert!(refused >= 2, "{refused}");
    assert!(whole >= 3, "{whole}");
}

#[test]
fn a_kept_verdict_is_held_within_the_limit_and_refused_memory_is_out_of_memory() {
    let tree = encode_tree(&[Entry {
        mode: b"100644",
        name: b".gitmodules",
        id: ObjectId([9; 20]),
    }])
    .unwrap();
    let at_special = |max_bytes| {
        let mut check = Check::new(WalkLimits { max_bytes });
        let tip = ObjectId([3; 20]);

        check.root(tip, None).unwrap();
        check.step(400).unwrap();
        check.answer(tip, Found::Body(Read::Tree, &tree)).unwrap();
        check.step(400).unwrap();
        check
            .answer(ObjectId([9; 20]), Found::Unread(ObjectType::Blob))
            .unwrap();
        assert!(matches!(check.step(400), Ok(CheckStep::Special(_))));
        check
    };
    let text = "x".repeat(1 << 20);
    let kept = |check: &mut Check| {
        check
            .special(
                ObjectId([9; 20]),
                Special::Gitmodules,
                SpecialFound::Kept(Some(&text)),
            )
            .map(drop)
    };
    let max_bytes = 64 * 1024;
    let mut small = at_special(max_bytes);

    assert_eq!(
        kept(&mut small),
        Err(WalkError::TooLarge { max: max_bytes })
    );
    assert!(small.bytes() <= max_bytes, "{}", small.bytes());

    let refused = refused_in_turn(1, || at_special(usize::MAX), kept);

    assert!(refused >= 1, "{refused}");
}

struct Fetched {
    objects: std::collections::BTreeMap<ObjectId, (ObjectType, Vec<u8>)>,
    history: Vec<ObjectId>,
    tags: Vec<ObjectId>,
    bases: std::collections::BTreeMap<ObjectId, ObjectId>,
}

impl Fetched {
    fn put(&mut self, kind: ObjectType, data: Vec<u8>) -> ObjectId {
        let id = hash(kind, &data);

        self.objects.insert(id, (kind, data));
        id
    }

    fn tree(&mut self, entries: &[(&str, &str, ObjectId)]) -> ObjectId {
        let entries: Vec<Entry<'_>> = entries
            .iter()
            .map(|(mode, name, id)| Entry {
                mode: mode.as_bytes(),
                name: name.as_bytes(),
                id: *id,
            })
            .collect();

        self.put(ObjectType::Tree, encode_tree(&entries).unwrap())
    }

    fn commit(&mut self, tree: ObjectId, parents: &[ObjectId], time: u64) -> ObjectId {
        let parents: String = parents.iter().map(|p| format!("parent {p}\n")).collect();
        let body = format!("tree {tree}\n{parents}committer c <c> {time} +0000\n\nm\n");
        let id = self.put(ObjectType::Commit, body.into_bytes());

        self.history.push(id);
        id
    }

    fn tag(&mut self, object: ObjectId, kind: ObjectType) -> ObjectId {
        let body = format!("object {object}\ntype {}\ntag t\n\nm\n", kind.name());
        let id = self.put(ObjectType::Tag, body.into_bytes());

        self.tags.push(id);
        id
    }
}

fn fetched() -> (Fetched, ObjectId, ObjectId) {
    let mut f = Fetched {
        objects: std::collections::BTreeMap::new(),
        history: Vec::new(),
        tags: Vec::new(),
        bases: std::collections::BTreeMap::new(),
    };
    let shared = f.put(ObjectType::Blob, b"shared".to_vec());
    let sub = f.tree(&[("100644", "s", shared)]);
    let mut blobs: Vec<ObjectId> = Vec::new();
    let mut parents: Vec<ObjectId> = Vec::new();
    let mut first = ObjectId::ZERO;
    let mut side = ObjectId::ZERO;

    for i in 0..6u64 {
        let blob = f.put(ObjectType::Blob, format!("version {i}").into_bytes());

        if let Some(&before) = blobs.last() {
            f.bases.insert(blob, before);
        }

        blobs.push(blob);

        let tree = f.tree(&[("40000", "d", sub), ("100644", "f", blob)]);
        let commit = f.commit(tree, &parents, i);

        if i == 0 {
            first = commit;
        }

        if i == 2 {
            side = f.commit(sub, &[commit], i);
        }

        parents = if i == 3 {
            vec![commit, side]
        } else {
            vec![commit]
        };
    }

    let last = parents[0];
    let tag = f.tag(last, ObjectType::Commit);

    f.tag(tag, ObjectType::Tag);

    (f, first, last)
}

#[derive(Clone, Copy)]
enum Looked {
    Look,
    Commits,
    Trees,
    Tags,
}

fn looked_up<'a>(f: &'a Fetched, kind: Looked, id: &ObjectId) -> Found<'a> {
    let Some((t, body)) = f.objects.get(id) else {
        return Found::Missing;
    };

    match (kind, t) {
        (Looked::Look | Looked::Commits, ObjectType::Commit) => Found::Body(Read::Commit, body),
        (Looked::Look | Looked::Tags, ObjectType::Tag) => Found::Body(Read::Tag, body),
        (Looked::Look, ObjectType::Tree | ObjectType::Blob) => Found::Unread(*t),
        (Looked::Trees, ObjectType::Tree) => Found::Body(Read::Tree, body),
        (Looked::Trees, ObjectType::Blob) => Found::Unread(ObjectType::Blob),
        (Looked::Trees, ObjectType::Commit) => Found::Body(Read::Commit, body),
        (Looked::Trees, ObjectType::Tag) => Found::Body(Read::Tag, body),
        (Looked::Commits | Looked::Tags, _) => Found::Missing,
    }
}

fn copied(ids: &[ObjectId], into: &mut [ObjectId; 8]) -> usize {
    into[..ids.len()].copy_from_slice(ids);
    ids.len()
}

fn drive_select(select: &mut Select, f: &Fetched) -> Result<(), WalkError> {
    let mut ids = [ObjectId::ZERO; 8];

    loop {
        let (kind, n) = match select.step(8)? {
            SelectStep::Done => return Ok(()),
            SelectStep::Wait => panic!("a wait with every id answered"),
            SelectStep::Expand(_) => {
                select.page(Page::Last(&f.history))?;
                continue;
            }
            SelectStep::TagRefs => {
                select.page(Page::Last(&f.tags))?;
                continue;
            }
            SelectStep::Look(s) => (Looked::Look, copied(s, &mut ids)),
            SelectStep::Commits(s) => (Looked::Commits, copied(s, &mut ids)),
            SelectStep::Trees(s) => (Looked::Trees, copied(s, &mut ids)),
            SelectStep::Tags(s) => (Looked::Tags, copied(s, &mut ids)),
        };

        for id in &ids[..n] {
            select.answer(*id, looked_up(f, kind, id))?;
        }
    }
}

fn drive_plan(plan: &mut Plan, f: &Fetched) -> Result<(), WalkError> {
    let mut ids = [ObjectId::ZERO; 8];

    while plan.objects().is_err() {
        let n = match plan.step(8)? {
            PlanStep::Bases(s) => copied(s, &mut ids),
            step @ (PlanStep::Wait | PlanStep::Send(_) | PlanStep::Done) => {
                panic!("{step:?} before the plan is made")
            }
        };

        for id in &ids[..n] {
            plan.answer(*id, f.bases.get(id).copied())?;
        }
    }

    while plan.step(8)? != PlanStep::Done {}

    Ok(())
}

fn selection_refused_in_turn(f: &Fetched, wants: &[ObjectId], common: &[ObjectId]) -> usize {
    for pass in 0.. {
        let mut select = Select::new(
            wants,
            common,
            true,
            WalkLimits {
                max_bytes: usize::MAX,
            },
        )
        .unwrap();

        match refusing(1, pass, || drive_select(&mut select, f)) {
            Ok(()) => return pass,
            Err(e @ WalkError::OutOfMemory { .. }) => {
                assert_eq!(select.step(8), Err(WalkError::Broken), "{e}");
            }
            Err(e) => panic!("pass {pass}: {e}"),
        }
    }

    unreachable!()
}

#[test]
fn a_selection_refused_memory_at_any_allocation_is_out_of_memory() {
    let (f, first, last) = fetched();
    let clone = selection_refused_in_turn(&f, &[last], &[]);
    let fetch = selection_refused_in_turn(&f, &[last], &[first]);

    assert!(clone >= 60, "{clone}");
    assert!(fetch >= 60, "{fetch}");
}

#[test]
fn planning_releases_selection_storage_before_reserving_the_plan() {
    let (f, first, last) = fetched();

    for common in [&[][..], &[first][..]] {
        let (select, before) = counting(|| {
            let mut select = Select::new(
                &[last],
                common,
                true,
                WalkLimits {
                    max_bytes: usize::MAX,
                },
            )
            .unwrap();
            drive_select(&mut select, &f).unwrap();
            select
        });
        let held = before.allocated - before.freed;
        let (plan, transition) = counting(|| select.plan(true).unwrap());
        let after = held + transition.allocated - transition.freed;

        assert_eq!(
            (held + transition.peak, plan.bytes()),
            (held.max(after), after)
        );
    }
}

#[test]
fn a_plan_refused_memory_at_any_allocation_is_out_of_memory() {
    let (f, first, last) = fetched();

    for pass in 0.. {
        let mut select = Select::new(
            &[last],
            &[first],
            true,
            WalkLimits {
                max_bytes: usize::MAX,
            },
        )
        .unwrap();

        drive_select(&mut select, &f).unwrap();

        let mut plan: Option<Plan> = None;
        let planned = refusing(1, pass, || {
            let plan = plan.insert(select.plan(true)?);

            drive_plan(plan, &f)
        });

        match planned {
            Ok(()) => {
                assert!(pass >= 8, "{pass}");
                assert!(plan.unwrap().deltas().unwrap() > 0);
                return;
            }
            Err(e @ WalkError::OutOfMemory { .. }) => {
                if let Some(plan) = &mut plan {
                    assert_eq!(plan.step(8), Err(WalkError::Broken), "{e}");
                }
            }
            Err(e) => panic!("pass {pass}: {e}"),
        }
    }
}
