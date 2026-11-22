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
use grove_format::pack::{
    self, At, Batch, Ingest, IngestError, Limits, Next, ReadError, Reader, Step,
};
use grove_format::pktline::{self, Bound, Lines, PktError};
use grove_format::request::{self, AdvertisedRef, BodyError, Head, RequestError, Service};
use grove_format::walk::{
    Ask, Check, CheckStep, Found, IdMap, Limits as WalkLimits, Page, Plan, PlanStep, Reach, Read,
    Scope, Select, SelectStep, SpecialFound, WalkError,
};
use grove_format::zlib::{self, ZlibError, deflate};
use grove_format_alloc_tests::{Count, counting, refusing};
use test_pack::{Entry as PackEntry, write_pack};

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

#[test]
fn a_delta_chain_releases_the_parent_before_copying_the_child() {
    let base = vec![0; 1 << 20];
    let child = [&base[..], b"y"].concat();
    let base_id = hash(ObjectType::Blob, &base);
    let child_id = hash(ObjectType::Blob, &child);
    let delta = |size| {
        let mut delta = [varint(size), varint(base.len() + 1), vec![0x80]].concat();

        for k in 1..16u8 {
            delta.extend([0x84, k]);
        }

        delta.extend([1, b'y']);
        delta
    };
    let first = delta(base.len());
    let second = delta(child.len());
    let (base_z, first_z, second_z) = (
        deflate(&base).unwrap(),
        deflate(&first).unwrap(),
        deflate(&second).unwrap(),
    );
    let pack = write_pack(
        &[
            PackEntry::Whole {
                id: base_id,
                kind: ObjectType::Blob,
                size: base.len(),
                z: &base_z,
            },
            PackEntry::Delta {
                id: child_id,
                base: base_id,
                size: first.len(),
                z: &first_z,
            },
            PackEntry::Delta {
                id: child_id,
                base: child_id,
                size: second.len(),
                z: &second_z,
            },
        ],
        false,
    );
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();

    assert!(matches!(reader.next(&pack), Ok(Step::Object(_))));
    let (step, count) = counting(|| reader.next(&pack));
    assert!(matches!(step, Ok(Step::Object(o)) if o.data == child));
    assert!(count.peak < (1 << 20) + (128 << 10), "{count:?}");

    let max = child.len();
    let mut reader = Reader::new(
        &pack,
        Limits {
            max_base_bytes: max,
            ..NO_LIMITS
        },
    )
    .unwrap();

    assert!(matches!(reader.next(&pack), Ok(Step::Object(_))));
    assert!(
        matches!(reader.next(&pack), Err(ReadError::BasesTooLarge { max: got, .. }) if got == max)
    );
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
    let read = refusing(128 << 10, 0, || Reader::new(&pack, NO_LIMITS).err());

    assert_eq!(
        read,
        Some(ReadError::OutOfMemory {
            size: 4000 * 56,
            at: None
        })
    );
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
fn deltas_filed_by_base_it_cannot_hold_are_out_of_memory() {
    let (_, pack) = ref_deltas(5000, true);
    let read = refusing(128 << 10, 1, || Reader::new(&pack, NO_LIMITS).err());

    assert_eq!(
        read,
        Some(ReadError::OutOfMemory {
            size: 5000 * 32,
            at: None
        })
    );
}

#[test]
fn deltas_ready_it_cannot_hold_are_out_of_memory() {
    let (id, pack) = ref_deltas(40_000, false);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();

    assert_eq!(reader.next(&pack), Ok(Step::NeedBase(id)));

    let given = refusing(128 << 10, 0, || {
        reader.give_base(ObjectType::Blob, b"hello")
    });

    assert_eq!(
        given,
        Err(ReadError::OutOfMemory {
            size: 40_000 * 4,
            at: Some(At::Base(id))
        })
    );
}

#[test]
fn ids_lacked_it_cannot_hold_are_out_of_memory() {
    let (_, pack) = ref_deltas(5000, true);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
    let answered = refusing(128 << 10, 0, || {
        loop {
            match reader.next(&pack) {
                Ok(Step::NeedBase(_)) => {
                    if let Err(error) = reader.no_base() {
                        return Some(error);
                    }
                }
                Ok(Step::Object(_) | Step::Done(_)) | Err(_) => return None,
            }
        }
    });

    let mut id = [1; 20];

    id[..4].copy_from_slice(&4096u32.to_be_bytes());
    assert_eq!(
        answered,
        Some(ReadError::OutOfMemory {
            size: 4097 * 20,
            at: Some(At::Base(ObjectId(id)))
        })
    );
}

#[test]
fn a_copy_of_a_base_the_pack_makes_it_cannot_hold_is_out_of_memory() {
    let size = 256 << 10;
    let (_, pack) = delta_on_zeros(size, true);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
    let step = refusing(size, 1, || reader.next(&pack));

    assert_eq!(
        step,
        Err(ReadError::OutOfMemory {
            size,
            at: Some(At::Entry(12))
        })
    );
}

#[test]
fn a_copy_of_a_base_given_it_cannot_hold_is_out_of_memory() {
    let size = 256 << 10;
    let (id, pack) = delta_on_zeros(size, false);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
    let base = vec![0; size];

    assert_eq!(reader.next(&pack), Ok(Step::NeedBase(id)));

    let given = refusing(size, 0, || reader.give_base(ObjectType::Blob, &base));

    assert_eq!(
        given,
        Err(ReadError::OutOfMemory {
            size,
            at: Some(At::Base(id))
        })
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
fn a_new_reader_keeps_at_most_88_bytes_an_entry_and_no_copy_of_the_pack() {
    const ENTRIES: u32 = 100_000;

    let (_, pack) = ref_deltas(ENTRIES, true);
    let (_reader, count) = counting(|| Reader::new(&pack, NO_LIMITS).unwrap());
    let bookkeeping = count.allocated - count.freed;

    assert!(
        bookkeeping <= 88 * ENTRIES as usize,
        "{} bytes an entry",
        bookkeeping as f64 / f64::from(ENTRIES)
    );
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_reader_keeps_at_most_96_bytes_an_entry_once_its_deltas_have_been_ready() {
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
    let ((_reader, objects, asked), count) = counting(|| {
        let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
        let mut objects = 0;

        let asked = loop {
            match reader.next(&pack).unwrap() {
                Step::Object(_) => objects += 1,
                Step::NeedBase(id) => break Some(id),
                Step::Done(_) => break None,
            }
        };

        (reader, objects, asked)
    });
    let bookkeeping = count.allocated - count.freed;

    assert_eq!((objects, asked), (DELTAS + 1, Some(absent)));
    assert!(
        bookkeeping <= 96 * entries.len(),
        "{} bytes for {} entries",
        bookkeeping,
        entries.len()
    );
}

#[test]
fn the_first_pass_allocates_nothing_the_size_of_a_whole_entrys_object() {
    let (_, pack) = delta_on_zeros(32 << 20, true);
    let (_reader, count) = counting(|| Reader::new(&pack, NO_LIMITS).unwrap());

    assert!(
        count.allocated < 128 << 10,
        "{} bytes allocated for a pack of {}",
        count.allocated,
        pack.len()
    );
}

#[test]
fn the_first_pass_does_not_hold_the_deltas_instructions() {
    let (_, pack, _) = delta_inserting(b"", 0, &vec![b'x'; 3 << 20]);
    let (_reader, count) = counting(|| Reader::new(&pack, NO_LIMITS).unwrap());

    assert!(count.peak < 128 << 10, "allocated: {count:?}");
}

#[test]
fn ingest_reports_the_body_of_a_base_it_keeps_until_its_delta_is_read() {
    let base = vec![0; 1 << 20];
    let (id, pack) = delta_on_zeros(base.len(), false);
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(&pack, 0).unwrap().next, Next::NeedBase(id));
    let before = ingest.bytes().unwrap();
    ingest.give_base(ObjectType::Blob, &base).unwrap();
    let with_base = ingest.bytes().unwrap();

    assert!(with_base >= before + base.len(), "{before} to {with_base}");
    assert_eq!(ingest.step(&pack, usize::MAX).unwrap().next, Next::Done(1));
    assert_eq!(ingest.bytes(), Some(0));
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_reader_of_one_delta_keeps_88_bytes_and_80_more_to_note_the_base_it_lacks() {
    let (base, pack) = ref_deltas(1, true);
    let (mut reader, new) = counting(|| Reader::new(&pack, NO_LIMITS).unwrap());

    assert_eq!(new.allocated - new.freed, 88);
    assert_eq!(reader.next(&pack), Ok(Step::NeedBase(base)));

    let (answer, noted) = counting(|| reader.no_base());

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

fn delta_inserting(base: &[u8], copied: usize, insert: &[u8]) -> (ObjectId, Vec<u8>, usize) {
    let id = hash(ObjectType::Blob, base);
    let mut delta = [varint(base.len()), varint(copied + insert.len())].concat();

    if copied > 0 {
        delta.extend([0x80 | 0x10 | 0x20, copied as u8, (copied >> 8) as u8]);
    }

    for chunk in insert.chunks(127) {
        delta.push(chunk.len() as u8);
        delta.extend_from_slice(chunk);
    }

    let made = [&base[..copied], insert].concat();
    let (base_z, delta_z) = (deflate(base).unwrap(), deflate(&delta).unwrap());
    let entries = [
        PackEntry::Whole {
            id,
            kind: ObjectType::Blob,
            size: base.len(),
            z: &base_z,
        },
        PackEntry::Delta {
            id: hash(ObjectType::Blob, &made),
            base: id,
            size: delta.len(),
            z: &delta_z,
        },
    ];

    let pack = write_pack(&entries, false);

    (hash(ObjectType::Blob, &made), pack, delta_z.len())
}

#[test]
fn a_copy_of_a_whole_entrys_stream_it_cannot_hold_is_out_of_memory_and_stays_so() {
    let data = incompressible(1 << 20);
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
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert!(z.len() > (1 << 20) + 1);

    let step = refusing(z.len(), 0, || ingest.step(&pack, usize::MAX));
    let error = IngestError::OutOfMemory { size: z.len(), id };

    assert_eq!(step, Err(error));
    assert_eq!(ingest.step(&pack, usize::MAX), Err(error));
}

#[test]
fn an_ingested_blob_without_deltas_does_not_hold_its_inflated_body() {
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
    let mut ingest = Ingest::new(&pack, NO_LIMITS);
    let (batch, count) = counting(|| ingest.step(&pack, usize::MAX).unwrap());
    let [object] = &batch.objects[..] else {
        panic!("expected one blob")
    };

    assert_eq!(
        (object.id, object.size, &object.z, &object.content),
        (id, data.len(), &z, &pack::Content::Blob)
    );
    assert!(count.peak < 128 << 10, "{count:?}");
}

#[test]
fn a_copy_of_a_deltas_stream_it_cannot_hold_is_out_of_memory() {
    let (made, pack, delta_z) = delta_inserting(b"", 0, &incompressible(1 << 20));
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(&pack, 0).map(|b| b.objects.len()), Ok(1));

    let step = refusing(delta_z, 0, || ingest.step(&pack, 0));

    assert_eq!(
        step,
        Err(IngestError::OutOfMemory {
            size: delta_z,
            id: made
        })
    );
}

#[test]
fn a_deltas_result_it_cannot_compress_for_lack_of_memory_is_out_of_memory() {
    let (made, pack, _) =
        delta_inserting(&incompressible(1 << 20), 0xffff, &incompressible(1 << 20));
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(&pack, 0).map(|b| b.objects.len()), Ok(1));

    let made_len = 0xffff + (1 << 20);
    let step = refusing(made_len / 2, 3, || ingest.step(&pack, 0));

    assert_eq!(
        step,
        Err(IngestError::OutOfMemory {
            size: made_len + 271 + 67 + 13,
            id: made
        })
    );
}

#[test]
fn a_whole_commits_body_is_allocated_once() {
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
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    let step = refusing(data.len(), 2, || ingest.step(&pack, usize::MAX)).unwrap();

    assert_eq!(step.objects[0].content, pack::Content::Commit(data));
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
    let mut ingest = Ingest::new(&pack, NO_LIMITS);
    let step = refusing(128 << 10, 0, || ingest.step(&pack, usize::MAX));

    assert!(
        matches!(step, Err(IngestError::OutOfMemory { id, .. }) if id == hash(ObjectType::Blob, b"")),
        "{step:?}"
    );
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_step_holds_at_most_its_budget_and_one_object_beside_the_reader() {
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
            id: hash(ObjectType::Blob, b),
            kind: ObjectType::Blob,
            size: b.len(),
            z,
        })
        .collect();
    let pack = write_pack(&entries, true);
    let one = streams[0].len();
    let budget = (one + (64 << 10)) * 7 / 2;
    let mut ingest = Ingest::new(&pack, NO_LIMITS);
    let mut batches = 0;

    loop {
        let (batch, count) = counting(|| ingest.step(&pack, budget).unwrap());
        let Batch { objects, next } = batch;
        let bytes: usize = objects.iter().map(|o| o.bytes().unwrap()).sum();
        let held = count.allocated.saturating_sub(count.freed);

        batches += 1;
        assert!(bytes <= budget, "a batch of {bytes} bytes");
        assert!(
            held <= budget + one + 4 * size_of::<pack::Ingested>(),
            "{held} bytes held"
        );

        if let Next::Done(_) = next {
            break;
        }
    }

    assert_eq!(batches, 6);
}

#[cfg(target_pointer_width = "64")]
#[test]
fn a_deltas_result_costs_a_step_no_more_than_its_bytes_say_while_it_is_deflated() {
    let base = incompressible(1 << 20);
    let mut delta = [varint(base.len()), varint(base.len() + 1)].concat();

    delta.push(0x80);

    for k in 1..16u8 {
        delta.extend([0x80 | 0x04, k]);
    }

    delta.extend([1, b'y']);

    let made = [&base[..], b"y"].concat();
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
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(&pack, 0).map(|b| b.objects.len()), Ok(1));

    let (batch, count) = counting(|| ingest.step(&pack, 0).unwrap());
    let [o] = &batch.objects[..] else {
        panic!("{} objects", batch.objects.len())
    };
    let flate2 = 128 << 10;

    assert_eq!(o.id, hash(ObjectType::Blob, &made));
    assert!(o.z.len() > made.len(), "{}", o.z.len());
    assert!(
        count.peak <= o.bytes().unwrap() + flate2,
        "{} held at most, {} counted",
        count.peak,
        o.bytes().unwrap()
    );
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
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(&pack, 0).map(|b| b.objects.len()), Ok(1));

    let (batch, count) = counting(|| ingest.step(&pack, 0).unwrap());
    let [o] = &batch.objects[..] else {
        panic!("{} objects", batch.objects.len())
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
        count.peak <= counted + delta.len() + flate2,
        "{} held at most, {counted} counted",
        count.peak
    );
}

#[test]
fn a_read_frees_its_reader_on_the_step_that_ends_it_done_or_refused() {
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
        let mut ingest = Ingest::new(&pack, NO_LIMITS);

        assert_eq!(ingest.step(&pack, 0).map(|b| b.next), Ok(Next::More));

        let held = ingest.bytes().unwrap();
        let (last, count) = counting(|| {
            loop {
                match ingest.step(&pack, 0) {
                    Ok(Batch {
                        next: Next::Done(n),
                        ..
                    }) => break Ok(n),
                    Ok(Batch {
                        next: Next::NeedBase(_),
                        ..
                    }) => ingest.no_base().unwrap(),
                    Ok(_) => {}
                    Err(error) => break Err(error),
                }
            }
        });

        assert_eq!(last, end);
        assert!(held > 0 && count.freed >= held, "{count:?}, {held} held");
        assert_eq!(ingest.bytes(), Some(0));
    }
}

#[test]
fn a_walk_reads_a_commits_parents_within_its_limit() {
    let max_bytes = 4096;
    let parents = format!("parent {}\n", ObjectId([1; 20])).repeat(10_000);
    let commit = format!("tree {}\n{parents}\n", ObjectId([2; 20]));
    let tip = ObjectId([3; 20]);
    let mut reach = Reach::new(&[], Scope::Everything, WalkLimits { max_bytes }).unwrap();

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
    let mut reach = Reach::new(&[], Scope::Everything, WalkLimits { max_bytes }).unwrap();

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
