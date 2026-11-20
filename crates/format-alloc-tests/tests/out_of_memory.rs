//! Each allocation `grove-format` says is fallible, refused: the call returns its module's
//! out-of-memory error, and does not abort. And each thing of a fixed size it writes on the
//! stack (an object's header to hash, a pkt-line's length, a pack entry's header), written with
//! every allocation refused.
//!
//! Each test refuses allocations of at least some size while the call under test runs, on its
//! own thread only (see `refusing`), letting through those before the one it means to refuse.
//! The sizes are chosen to refuse that one and nothing else.
//!
//! AGENTS.md states three allocations that still abort, and these tests leave them be:
//!
//! - the fixed working memory flate2 allocates for itself, infallibly (32 to 64 KiB to inflate,
//!   64 to 128 KiB to deflate, as measured with this allocator), so a test that inflates or
//!   deflates refuses only from 128 KiB up;
//! - the reader's map of the bases it holds, and
//! - the writer's map of the offsets of the entries it wrote: both `BTreeMap`s, which the
//!   standard library cannot grow fallibly, and both bounded by the caller's count of objects
//!   ([`Limits::max_objects`] for the reader, the count promised for the writer).
//!
//! A function that returns a `String` for a person to read (`ObjectId::to_hex`, `Display`)
//! allocates plainly, as AGENTS.md allows, and is not tested here.

// Tests may unwrap, panic, index, add and cast: a failure is the test failing.
#![allow(
    clippy::unwrap_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation
)]

use grove_format::delta::{self, DeltaError};
use grove_format::fsck::{self, FsckError, Special};
use grove_format::object::{
    Commit, Entry, ObjectError, ObjectId, ObjectType, encode_commit, encode_tree, hash,
    parse_commit, parse_tree,
};
use grove_format::pack::{
    self, At, Batch, Ingest, IngestError, Limits, Next, ReadError, Reader, Step, Writer,
};
use grove_format::pktline::{self, Bound, Lines, PktError};
use grove_format::request::{self, AdvertisedRef, BodyError, Head, RequestError, Service};
use grove_format::walk::{
    Ask, Check, CheckStep, Found, IdMap, Limits as WalkLimits, Page, Plan, PlanStep, Reach, Read,
    Scope, Select, SelectStep, SpecialFound, WalkError,
};
use grove_format::zlib::{self, ZlibError, deflate};
use grove_format_alloc_tests::{Count, counting, refusing};

/// No limit worth the name.
const NO_LIMITS: Limits = Limits {
    max_pack_bytes: usize::MAX,
    max_object_bytes: usize::MAX,
    max_objects: u32::MAX,
    max_total_bytes: u64::MAX,
    max_base_bytes: usize::MAX,
};

/// Bytes no compressor shrinks, from a fixed sequence.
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

/// A pack of `entries`, written with the crate's writer.
fn write_pack(entries: &[pack::Entry<'_>], ofs: bool) -> Vec<u8> {
    let (mut writer, header) = Writer::new(entries.len() as u32, ofs);
    let mut out = header.to_vec();

    for e in entries {
        for part in writer.entry(e).unwrap().parts() {
            out.extend_from_slice(part);
        }
    }

    out.extend(writer.finish().unwrap());
    out
}

/// A pack of a blob of `size` zeros and an ofs-delta on it that makes "x", if `with_blob`;
/// otherwise a thin pack of that delta alone, naming the blob by its id.
fn delta_on_zeros(size: usize, with_blob: bool) -> (ObjectId, Vec<u8>) {
    let zeros = vec![0; size];
    let id = hash(ObjectType::Blob, &zeros);
    let delta = [&varint(size)[..], &[1, 1, b'x']].concat();
    let (blob_z, delta_z) = (deflate(&zeros).unwrap(), deflate(&delta).unwrap());
    let blob = pack::Entry::Whole {
        id,
        kind: ObjectType::Blob,
        size,
        z: &blob_z,
    };
    let on_it = pack::Entry::Delta {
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

/// A git varint, 7 bits a byte, lowest first.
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
    // From an empty base, a result of 4,096 bytes.
    let delta = [0, 0x80, 0x20, 1, b'x'];
    let made = refusing(1024, 0, || delta::apply(b"", &delta, usize::MAX));

    assert_eq!(made, Err(DeltaError::OutOfMemory { size: 4096 }));
}

#[test]
fn an_inflated_stream_it_cannot_hold_is_out_of_memory() {
    let z = deflate(&vec![0; 2 << 20]).unwrap();
    let inflated = refusing(1 << 20, 0, || zlib::inflate(&z, 2 << 20));

    // The first room it asks for: 1 MiB, before the stream has shown it makes more.
    assert_eq!(inflated, Err(ZlibError::OutOfMemory { size: 1 << 20 }));
}

#[test]
fn a_deflated_stream_it_cannot_hold_is_out_of_memory() {
    let data = vec![0; 4 << 20];
    let deflated = refusing(1 << 20, 0, || deflate(&data));

    // The room it asks for, at once: zlib's compressBound of 4 MiB, 4 MiB, 1,024, 256 and 13.
    assert_eq!(
        deflated,
        Err(ZlibError::OutOfMemory {
            size: (4 << 20) + 1024 + 256 + 13
        })
    );
}

#[test]
fn an_index_of_entries_it_cannot_hold_is_out_of_memory() {
    // 4,000 empty blobs: a pack of about 36 KB, an index of 56 bytes an entry.
    let z = deflate(b"").unwrap();
    let blob = pack::Entry::Whole {
        id: hash(ObjectType::Blob, b""),
        kind: ObjectType::Blob,
        size: 0,
        z: &z,
    };
    let pack = write_pack(&vec![blob; 4000], true);
    let read = refusing(128 << 10, 0, || Reader::new(&pack, NO_LIMITS).err());

    // Room for the 4,000 entries the header counts, reserved at once.
    assert_eq!(
        read,
        Some(ReadError::OutOfMemory {
            size: 4000 * 56,
            at: None
        })
    );
}

/// A thin pack of `count` ref-deltas that make "x" from a base of 5 bytes outside the pack:
/// each its own, made-up, if `distinct`, otherwise all the blob "hello". And the first base.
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
    let entries: Vec<pack::Entry<'_>> = (0..count)
        .map(|i| pack::Entry::Delta {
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
    // The copy of the pack and the index of 56 bytes an entry are let through; the deltas filed
    // by base, 32 bytes each, are not.
    let read = refusing(128 << 10, 2, || Reader::new(&pack, NO_LIMITS).err());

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
    // 40,000 deltas wait for one base; once it is given, all are ready at once.
    let (id, pack) = ref_deltas(40_000, false);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();

    assert_eq!(reader.next(), Ok(Step::NeedBase(id)));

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
    // 5,000 deltas, each on a base the caller lacks: the list of them grows past 4,096 ids.
    let (_, pack) = ref_deltas(5000, true);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
    let answered = refusing(128 << 10, 0, || {
        loop {
            match reader.next() {
                Ok(Step::NeedBase(_)) => {
                    if let Err(error) = reader.no_base() {
                        return Some(error);
                    }
                }
                Ok(Step::Object(_) | Step::Done(_)) | Err(_) => return None,
            }
        }
    });

    // The 4,097th base asked for, the 4,097th delta's.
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
fn a_copy_of_the_pack_it_cannot_hold_is_out_of_memory() {
    let data = incompressible(256 << 10);
    let z = deflate(&data).unwrap();
    let pack = write_pack(
        &[pack::Entry::Whole {
            id: hash(ObjectType::Blob, &data),
            kind: ObjectType::Blob,
            size: data.len(),
            z: &z,
        }],
        true,
    );
    // The copy of the pack is the first allocation this large, before the blob is inflated.
    let read = refusing(data.len(), 0, || Reader::new(&pack, NO_LIMITS).err());

    assert_eq!(
        read,
        Some(ReadError::OutOfMemory {
            size: pack.len(),
            at: None
        })
    );
}

// The copy is made before anything of the pack is read, so the reader checks and keeps the same
// bytes: a pack whose checksum is wrong is out of memory, not refused, when the copy cannot be had.
#[test]
fn the_copy_of_the_pack_is_made_before_anything_of_it_is_checked() {
    let z = deflate(b"").unwrap();
    let mut pack = write_pack(
        &[pack::Entry::Whole {
            id: hash(ObjectType::Blob, b""),
            kind: ObjectType::Blob,
            size: 0,
            z: &z,
        }],
        true,
    );
    let last = pack.len() - 1;

    pack[last] ^= 1;

    assert_eq!(
        Reader::new(&pack, NO_LIMITS).err(),
        Some(ReadError::BadChecksum)
    );
    assert_eq!(
        refusing(pack.len(), 0, || Reader::new(&pack, NO_LIMITS).err()),
        Some(ReadError::OutOfMemory {
            size: pack.len(),
            at: None
        })
    );
}

#[test]
fn a_copy_of_a_base_the_pack_makes_it_cannot_hold_is_out_of_memory() {
    let size = 256 << 10;
    let (_, pack) = delta_on_zeros(size, true);
    let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
    // The blob is inflated, then copied to be held for the delta: the copy is refused.
    let step = refusing(size, 1, || reader.next());

    // The blob is the pack's first entry.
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

    assert_eq!(reader.next(), Ok(Step::NeedBase(id)));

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
    // A name of 2,048 bytes, whose tree is past the refusal; then entries too many to sort by
    // reference within it.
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

    // `git hash-object -t blob /dev/null`
    assert_eq!(id.to_hex(), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
}

#[test]
fn a_pkt_lines_length_is_written_without_an_allocation() {
    // The line itself is let through; nothing after it may allocate.
    let encoded = refusing(1, 1, || pktline::encode(b"x"));

    assert_eq!(encoded, Ok(b"0005x".to_vec()));
}

#[test]
fn an_entrys_header_is_written_without_an_allocation() {
    let z = deflate(b"").unwrap();
    let base = hash(ObjectType::Blob, b"");
    let blob = pack::Entry::Whole {
        id: base,
        kind: ObjectType::Blob,
        size: 0,
        z: &z,
    };
    let delta = pack::Entry::Delta {
        id: hash(ObjectType::Blob, b"x"),
        base,
        size: 4,
        z: &z,
    };
    // Without ofs-deltas the writer keeps no map of offsets: a whole object and a ref-delta.
    let (mut writer, _) = Writer::new(2, false);
    let [whole, by_id] = refusing(1, 0, || [writer.entry(&blob), writer.entry(&delta)]);
    // With them, the map's first node is made for the blob; the ofs-delta after it fits in it.
    let (mut writer, _) = Writer::new(2, true);
    let _blob = writer.entry(&blob).unwrap();
    let by_offset = refusing(1, 0, || writer.entry(&delta));

    // Type 3 and size 0; type 7 and size 4, then the base's id; type 6 and size 4, then the
    // distance back to the blob: its 1-byte header and its 8-byte stream.
    assert_eq!(whole.unwrap().parts()[0], [0x30]);
    assert_eq!(by_id.unwrap().parts()[0], [&[0x74][..], &base.0].concat());
    assert_eq!(by_offset.unwrap().parts()[0], [0x64, 9]);
}

#[test]
fn a_side_band_packet_it_cannot_hold_is_out_of_memory() {
    let mut packets = pktline::sideband(1, b"x", pktline::MAX_PACKET).unwrap();
    let packet = refusing(1, 0, || packets.next());

    assert_eq!(packet, Some(Err(PktError::OutOfMemory)));
}

// The figures are for a 64-bit host, as `Limits::max_objects` says.
#[cfg(target_pointer_width = "64")]
#[test]
fn a_new_reader_keeps_at_most_88_bytes_an_entry_beside_the_pack() {
    const ENTRIES: u32 = 100_000;

    let (_, pack) = ref_deltas(ENTRIES, true);
    let (reader, count) = counting(|| Reader::new(&pack, NO_LIMITS).unwrap());
    let held = count.allocated - count.freed;
    // What the reader keeps beside its copy of the pack.
    let bookkeeping = held - reader.pack().len();

    assert!(
        bookkeeping <= 88 * ENTRIES as usize,
        "{} bytes an entry",
        bookkeeping as f64 / f64::from(ENTRIES)
    );
}

// 1,000 deltas wait for a base that comes after them, so all are ready at once when it does;
// the last entry's base is in no pack, so the read then stops at a question.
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
    let delta = |base, z| pack::Entry::Delta {
        id: hash(ObjectType::Blob, b"x"),
        base,
        size: 4,
        z,
    };
    let mut entries = vec![delta(empty, &z_empty[..]); DELTAS];

    entries.push(pack::Entry::Whole {
        id: empty,
        kind: ObjectType::Blob,
        size: 0,
        z: &z_blob,
    });
    entries.push(delta(absent, &z_absent[..]));

    let pack = write_pack(&entries, false);
    let ((reader, objects, asked), count) = counting(|| {
        let mut reader = Reader::new(&pack, NO_LIMITS).unwrap();
        let mut objects = 0;

        // Each object is dropped as it comes, as a caller that has stored it would.
        let asked = loop {
            match reader.next().unwrap() {
                Step::Object(_) => objects += 1,
                Step::NeedBase(id) => break Some(id),
                Step::Done(_) => break None,
            }
        };

        (reader, objects, asked)
    });
    let held = count.allocated - count.freed;
    let bookkeeping = held - reader.pack().len();

    assert_eq!((objects, asked), (DELTAS + 1, Some(absent)));
    // 88 for the index and the filing, and 8 for a place in the list of the ready, which has
    // room for 1,024. The map of bases held is empty again and keeps nothing.
    assert!(
        bookkeeping <= 96 * entries.len(),
        "{} bytes for {} entries",
        bookkeeping,
        entries.len()
    );
}

// The first pass learns where a whole entry ends without holding the object: a blob of
// 32 MiB of zeros, its stream 32 KiB, costs the reader its copy of the pack, its bookkeeping
// and zlib's fixed working memory (under 64 KiB), never the 32 MiB.
#[test]
fn the_first_pass_allocates_nothing_the_size_of_a_whole_entrys_object() {
    let (_, pack) = delta_on_zeros(32 << 20, true);
    let (reader, count) = counting(|| Reader::new(&pack, NO_LIMITS).unwrap());

    assert!(
        count.allocated - reader.pack().len() < 128 << 10,
        "{} bytes allocated beside the copy of a pack of {}",
        count.allocated - reader.pack().len(),
        reader.pack().len()
    );
}

// A vector's first entry reserves room for four: one base lacked costs 80 bytes, not 20.
#[cfg(target_pointer_width = "64")]
#[test]
fn a_reader_of_one_delta_keeps_88_bytes_and_80_more_to_note_the_base_it_lacks() {
    let (base, pack) = ref_deltas(1, true);
    let (mut reader, new) = counting(|| Reader::new(&pack, NO_LIMITS).unwrap());

    assert_eq!(new.allocated - new.freed - reader.pack().len(), 88);
    assert_eq!(reader.next(), Ok(Step::NeedBase(base)));

    let (answer, noted) = counting(|| reader.no_base());

    assert_eq!(answer, Ok(()));
    assert_eq!((noted.allocated, noted.freed), (80, 0));
}

/// A tree of `pairs` pairs of files, `a00000` then `a00000!` and so on: sorted, and each pair
/// leaves the first name among the files whose name may come back as a directory's, which the
/// check keeps until the end.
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

    // Room for a name for each of the 16,383 entries after the first, reserved at once.
    let checked = refusing(64 << 10, 0, || fsck::check(ObjectType::Tree, &tree));

    assert_eq!(checked, Err(FsckError::OutOfMemory));
}

/// A tree of files named `names`, in that order.
fn tree_of(names: impl Iterator<Item = String>) -> Vec<u8> {
    names
        .flat_map(|name| [b"100644 ", name.as_bytes(), b"\0", &[1; 20]].concat())
        .collect()
}

// The figure is for a 64-bit host, where a name held is a reference of 16 bytes.
#[cfg(target_pointer_width = "64")]
#[test]
fn a_trees_check_allocates_at_most_16_bytes_for_each_entry_but_the_last() {
    const ENTRIES: usize = 20_000;

    // Half the names stay among those that may come back as a directory's.
    let alternating = tree_of_candidates(ENTRIES / 2);
    // Every name but the last does: `a`, `a!`, `a!!` and so on.
    let chained = tree_of((0..1000).map(|i| format!("a{}", "!".repeat(i))));
    // None does.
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
    // The same blob but for the byte before the newline: 0xff, which is read both ways, and a
    // byte that is not, which is read once. The value is longest in the first reading, which
    // reads 0xff as a byte.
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

/// `lines` as pkt-lines and a flush, and read back.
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

    // Room for the 2,000 commands the lines hold, reserved at once.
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
        // A delim, written by hand: the second line.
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

/// A pack of a blob, and a ref-delta on it that inserts `insert` after copying the first
/// `copied` bytes of it (at most 64 KiB), in 127-byte inserts; the id of what the delta makes,
/// and the length of the delta's stream.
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
        pack::Entry::Whole {
            id,
            kind: ObjectType::Blob,
            size: base.len(),
            z: &base_z,
        },
        pack::Entry::Delta {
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
        &[pack::Entry::Whole {
            id,
            kind: ObjectType::Blob,
            size: data.len(),
            z: &z,
        }],
        true,
    );
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    // The inflated blob takes 1 MiB and a byte; only the copy of its stream is larger.
    assert!(z.len() > (1 << 20) + 1);

    let step = refusing(z.len(), 0, || ingest.step(usize::MAX));
    let error = IngestError::OutOfMemory { size: z.len(), id };

    assert_eq!(step, Err(error));
    assert_eq!(ingest.step(usize::MAX), Err(error));
}

#[test]
fn a_copy_of_a_deltas_stream_it_cannot_hold_is_out_of_memory() {
    // On an empty base, 1 MiB inserted: a delta of more than 1 MiB, its stream larger still.
    let (made, pack, delta_z) = delta_inserting(b"", 0, &incompressible(1 << 20));
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(0).map(|b| b.objects.len()), Ok(1));

    // Inflating the delta takes its size and a byte, and its result 1 MiB: the stream, a
    // little larger than the delta, is the first allocation this large.
    let step = refusing(delta_z, 0, || ingest.step(0));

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
    // A base of 1 MiB of noise, and a delta that copies 64 KiB of it and inserts 1 MiB more.
    let (made, pack, _) =
        delta_inserting(&incompressible(1 << 20), 0xffff, &incompressible(1 << 20));
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(0).map(|b| b.objects.len()), Ok(1));

    let made_len = 0xffff + (1 << 20);
    // Let through the delta's inflating (one allocation of its size: the first pass found it),
    // its result and the copy of its stream; refuse the room deflate asks for, zlib's
    // compressBound of the result: 1,114,111 bytes, 271, 67 and 13.
    let step = refusing(made_len / 2, 3, || ingest.step(0));

    assert_eq!(
        step,
        Err(IngestError::OutOfMemory {
            size: made_len + 271 + 67 + 13,
            id: made
        })
    );
}

#[test]
fn a_commits_bytes_it_cannot_copy_to_their_own_size_are_out_of_memory() {
    // A commit of 1 MiB of noise: its stream is larger still.
    let data = incompressible(1 << 20);
    let z = deflate(&data).unwrap();
    let id = hash(ObjectType::Commit, &data);
    let pack = write_pack(
        &[pack::Entry::Whole {
            id,
            kind: ObjectType::Commit,
            size: data.len(),
            z: &z,
        }],
        true,
    );
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    // Let through the commit's inflating (its size and a byte) and the copy of its stream;
    // refuse the copy of its bytes to an allocation of their own size.
    let step = refusing(data.len(), 2, || ingest.step(usize::MAX));

    assert_eq!(
        step,
        Err(IngestError::OutOfMemory {
            size: data.len(),
            id
        })
    );
}

#[test]
fn a_batch_it_cannot_hold_is_out_of_memory() {
    // 20,000 empty blobs in one batch: room for them grows past 128 KiB.
    let z = deflate(b"").unwrap();
    let blob = pack::Entry::Whole {
        id: hash(ObjectType::Blob, b""),
        kind: ObjectType::Blob,
        size: 0,
        z: &z,
    };
    let pack = write_pack(&vec![blob; 20_000], true);
    let mut ingest = Ingest::new(&pack, NO_LIMITS);
    let step = refusing(128 << 10, 0, || ingest.step(usize::MAX));

    assert!(
        matches!(step, Err(IngestError::OutOfMemory { id, .. }) if id == hash(ObjectType::Blob, b"")),
        "{step:?}"
    );
}

// What a step holds beside the reader: its batch, which costs at most the budget, and one object
// held back.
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
    let entries: Vec<pack::Entry<'_>> = blobs
        .iter()
        .zip(&streams)
        .map(|(b, z)| pack::Entry::Whole {
            id: hash(ObjectType::Blob, b),
            kind: ObjectType::Blob,
            size: b.len(),
            z,
        })
        .collect();
    let pack = write_pack(&entries, true);
    let one = streams[0].len();
    // An object costs its stream and its 64 KiB inflated: three fit.
    let budget = (one + (64 << 10)) * 7 / 2;
    let mut ingest = Ingest::new(&pack, NO_LIMITS);
    let mut batches = 0;

    loop {
        let (batch, count) = counting(|| ingest.step(budget).unwrap());
        let Batch { objects, next } = batch;
        let bytes: usize = objects.iter().map(|o| o.bytes().unwrap()).sum();
        // The step that ends the read frees the reader's copy of the pack: more than it made.
        let held = count.allocated.saturating_sub(count.freed);

        batches += 1;
        assert!(bytes <= budget, "a batch of {bytes} bytes");
        // Three objects, the one held back, and a vector of room for four of them.
        assert!(
            held <= budget + one + 4 * size_of::<pack::Ingested>(),
            "{held} bytes held"
        );

        if let Next::Done(_) = next {
            break;
        }
    }

    // Three objects a batch, five times, then the last with the end.
    assert_eq!(batches, 6);
}

// A delta's result is deflated into one buffer of the bound of its size, and its stream copied
// out of it to one of its own length: what the step holds then, the object, the buffer and the
// copy, is what the object's bytes count, beside flate2's own working memory.
#[cfg(target_pointer_width = "64")]
#[test]
fn a_deltas_result_costs_a_step_no_more_than_its_bytes_say_while_it_is_deflated() {
    // A base of 1 MiB of noise, and a delta that copies all of it, 64 KiB at a time (a copy
    // with no size bytes is of 64 KiB), and inserts a byte: a result of 1 MiB and a byte.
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
            pack::Entry::Whole {
                id: hash(ObjectType::Blob, &base),
                kind: ObjectType::Blob,
                size: base.len(),
                z: &base_z,
            },
            pack::Entry::Delta {
                id: hash(ObjectType::Blob, &made),
                base: hash(ObjectType::Blob, &base),
                size: delta.len(),
                z: &delta_z,
            },
        ],
        false,
    );
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(0).map(|b| b.objects.len()), Ok(1));

    let (batch, count) = counting(|| ingest.step(0).unwrap());
    let [o] = &batch.objects[..] else {
        panic!("{} objects", batch.objects.len())
    };
    // flate2's working memory to deflate, as this allocator measures it (the module doc above).
    let flate2 = 128 << 10;

    assert_eq!(o.id, hash(ObjectType::Blob, &made));
    // The result does not shrink: the copy of its stream is as large as the result.
    assert!(o.z.len() > made.len(), "{}", o.z.len());
    assert!(
        count.peak <= o.bytes().unwrap() + flate2,
        "{} held at most, {} counted",
        count.peak,
        o.bytes().unwrap()
    );
}

// While a delta is applied its instructions, inflated, are held beside the result, and an
// object's bytes do not count them: a valid delta can be several times longer than its result.
#[cfg(target_pointer_width = "64")]
#[test]
fn a_deltas_instructions_are_held_while_it_is_applied_and_not_counted_in_its_bytes() {
    // A base of 64 KiB of noise, and a delta that copies one byte of it at a time, 4 bytes an
    // instruction: a result of 1 MiB from 4 MiB of instructions.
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
            pack::Entry::Whole {
                id: hash(ObjectType::Blob, &base),
                kind: ObjectType::Blob,
                size: base.len(),
                z: &base_z,
            },
            pack::Entry::Delta {
                id: hash(ObjectType::Blob, &made),
                base: hash(ObjectType::Blob, &base),
                size: delta.len(),
                z: &delta_z,
            },
        ],
        false,
    );
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(ingest.step(0).map(|b| b.objects.len()), Ok(1));

    let (batch, count) = counting(|| ingest.step(0).unwrap());
    let [o] = &batch.objects[..] else {
        panic!("{} objects", batch.objects.len())
    };
    let flate2 = 128 << 10;
    let counted = o.bytes().unwrap();

    assert_eq!(o.id, hash(ObjectType::Blob, &made));
    // The instructions and the result at once, more than the object counts; and no more than
    // it counts, the instructions and flate2's working memory.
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

// The pack's copy is freed by the step that ends the read, not when the `Ingest` is dropped: a
// binding's host may drop it much later.
#[test]
fn a_read_frees_its_copy_of_the_pack_on_the_step_that_ends_it_done_or_refused() {
    let data = incompressible(256 << 10);
    let z = deflate(&data).unwrap();
    let blob = pack::Entry::Whole {
        id: hash(ObjectType::Blob, &data),
        kind: ObjectType::Blob,
        size: data.len(),
        z: &z,
    };
    let delta = [5, 1, 1, b'x'];
    let delta_z = deflate(&delta).unwrap();
    let absent = pack::Entry::Delta {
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

        assert_eq!(ingest.step(0).map(|b| b.next), Ok(Next::More));

        let (last, count) = counting(|| {
            loop {
                match ingest.step(0) {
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
        assert!(
            count.freed >= pack.len(),
            "{count:?}, a pack of {}",
            pack.len()
        );
        assert_eq!(ingest.pack_len(), 0);
    }
}

// A commit of 10,000 parents, answered to a walk of 4 KiB: its parents are read in place, and
// collected only as far as the limit lets. Collected whole first (as `parse_commit` collects
// them), they took 491,520 bytes before the limit was looked at.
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
    // What the call left allocated is within the limit; on its way it held at most twice
    // that: a vector grown is copied from its old room to its new, both held for a moment.
    assert!(count.allocated - count.freed <= max_bytes, "{count:?}");
    assert!(count.peak <= 2 * max_bytes, "{count:?}");
    assert!(reach.bytes() <= max_bytes, "{}", reach.bytes());
    assert_eq!(reach.step(400), Err(WalkError::Broken));
}

// The reviewer's case: a commit of 10,000 parents under a limit of 64 KiB allocated 57.8 MB on
// its way to being refused, since near the limit the list of names grew by one at a time, each
// growth a copy. Grown to the most the limit lets once doubling does not fit, it is copied at
// most once more: what is allocated is the doublings up to the limit (under twice the limit)
// and that last growth, with the walk's other small vectors.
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

/// The `n`th of a list of ids spread as SHA-1s are.
fn spread(n: u64) -> ObjectId {
    hash(ObjectType::Blob, &n.to_le_bytes())
}

// Each allocation of an insert refused in turn: the batch, the fan-out tables, the room for
// the merges, the new run, the list of runs and of fresh ids. Each refusal is out of memory,
// and the map holds the ids it held, with their numbers.
#[test]
fn an_insert_refused_memory_at_any_allocation_keeps_the_ids_the_map_held() {
    // A run of 100 ids, then 300 more, which take it in: the new run is the larger, so the
    // merge is into its room.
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

    // The batch grown to 300; the new run's room for 400, the merge's; its fan-out table;
    // the list of runs grown to two; the list of fresh ids grown to 300.
    assert_eq!(refused, 5);
}

// The one exception to a refused insert leaving the bytes as they were: the batch grows before
// the limit is checked, and is given its old room back by being freed and grown again; where
// the host has no memory for that, it stays empty. The map then holds less than before, never
// more, and every id it held.
#[test]
fn a_refused_insert_whose_batch_cannot_have_its_room_back_holds_fewer_bytes_and_every_id() {
    let max_bytes = 20_000;
    let mut map = IdMap::new(WalkLimits { max_bytes });
    let few: Vec<ObjectId> = (0..100).map(spread).collect();
    let many: Vec<ObjectId> = (1000..1400).map(spread).collect();

    map.insert(&few).unwrap();

    let held: Vec<(ObjectId, u32)> = map.iter().collect();
    let before = map.bytes();

    // The batch's growth to 400 ids, within the limit, is let through; the new run's room is
    // past it, so the insert is refused, and the batch's room for 100 again is refused too.
    assert_eq!(
        refusing(1, 1, || map.insert(&many).map(<[ObjectId]>::len)),
        Err(WalkError::TooLarge { max: max_bytes })
    );
    // The batch's 100 slots of 24 bytes are no longer held.
    assert_eq!(map.bytes(), before - 100 * 24);
    assert_eq!(map.iter().collect::<Vec<_>>(), held);
}

#[test]
fn a_copy_of_a_pack_filled_in_by_the_caller_it_cannot_hold_is_out_of_memory_and_never_filled() {
    let len = 256 << 10;
    let mut ingest = refusing(len, 0, || {
        Ingest::new_filled(len as u64, NO_LIMITS, |_| {
            panic!("filled a copy it could not hold")
        })
    });

    assert_eq!(
        ingest.step(usize::MAX).err(),
        Some(IngestError::Read(ReadError::OutOfMemory {
            size: len,
            at: None
        }))
    );
}

#[test]
fn a_base_filled_in_by_the_caller_that_its_length_refuses_is_refused_with_no_allocation_and_never_filled()
 {
    let (id, pack) = delta_on_zeros(5, false);
    let at = At::Base(id);
    let mib = 1 << 20;
    let small = |total, base| Limits {
        max_total_bytes: total,
        max_base_bytes: base,
        ..NO_LIMITS
    };
    let (total, room) = (small(mib, 1 << 20), small(u64::MAX, 1 << 20));
    // [the base's length, whether it was asked for, the limits, what the read is refused with];
    // 2^32 and more are beyond what a usize holds on 32 bits.
    let cases = [
        (2 << 30, false, total, ReadError::UnaskedBase),
        (u64::MAX, false, total, ReadError::UnaskedBase),
        (
            mib + 1,
            true,
            total,
            ReadError::TotalTooLarge { at, max: mib },
        ),
        (
            2 << 30,
            true,
            total,
            ReadError::TotalTooLarge { at, max: mib },
        ),
        (
            mib + 1,
            true,
            room,
            ReadError::BasesTooLarge { at, max: 1 << 20 },
        ),
        (
            1 << 32,
            true,
            room,
            ReadError::BasesTooLarge { at, max: 1 << 20 },
        ),
        (
            1 << 40,
            true,
            room,
            ReadError::BasesTooLarge { at, max: 1 << 20 },
        ),
    ];

    for (len, asked, limits, refused) in cases {
        let mut ingest = Ingest::new(&pack, limits);

        if asked {
            assert_eq!(
                ingest.step(usize::MAX).map(|b| b.next),
                Ok(Next::NeedBase(id))
            );
        }

        let (given, count) = counting(|| {
            ingest.give_base_filled(ObjectType::Blob, len, |_| {
                panic!("filled a base it refused")
            })
        });

        // What it frees is the reader, which a refusal ends.
        assert_eq!(
            (given, count.allocated, count.peak),
            (Err(IngestError::Read(refused)), 0, 0),
            "{len}"
        );
    }
}

#[test]
fn a_copy_of_a_base_filled_in_by_the_caller_it_cannot_hold_is_out_of_memory_and_never_filled() {
    let size = 256 << 10;
    let (id, pack) = delta_on_zeros(size, false);
    let mut ingest = Ingest::new(&pack, NO_LIMITS);

    assert_eq!(
        ingest.step(usize::MAX).map(|b| b.next),
        Ok(Next::NeedBase(id))
    );

    let given = refusing(size, 0, || {
        ingest.give_base_filled(ObjectType::Blob, size as u64, |_| {
            panic!("filled a copy it could not hold")
        })
    });

    assert_eq!(
        given,
        Err(IngestError::Read(ReadError::OutOfMemory {
            size,
            at: Some(At::Base(id))
        }))
    );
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

    // The list of lines, grown past 64 KiB, comes first (4,096 lines of 24 bytes); then, with
    // its growth let through (once, to 4,096, for the 4,000 commands; to 4,096 and 8,192 for the
    // v1 fetch's 8,192 wants; to 16,384 too for the v2 fetch's, after its command and delim),
    // the list of commands, reserved at once, or of the wants, grown to 4,096 of 20 bytes.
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
fn an_advertisement_it_cannot_hold_is_out_of_memory() {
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
    let written = request::advertisement(Service::UploadPack, &refs, head, false);

    // 2,000 lines of 68 bytes, the first with the capabilities' 81 more, after the service's
    // 34 and before a flush: the advertisement grows past 64 KiB.
    assert_eq!(written.as_ref().map(Vec::len), Ok(136_118));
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

/// A tree of a `.gitmodules` (`[9; 20]`), a directory (`[8; 20]`) and `files` files of ids spread
/// as SHA-1s are.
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

/// A check of the root tree `[3; 20]`, handed out and not answered.
fn check_of_tree() -> Check {
    let mut check = Check::new(WalkLimits {
        max_bytes: usize::MAX,
    });

    check.root(ObjectId([3; 20]), None).unwrap();
    assert!(matches!(check.step(400), Ok(CheckStep::Look(_))));
    check
}

/// Whether `e` is a refusal for want of memory: the walk's own, or the object check's.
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

/// Runs `call` on the check `setup` makes with each allocation of at least `at_least` bytes
/// refused in turn, until one runs whole: each refusal is out of memory, and breaks the check.
/// How many were refused.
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

// A tree of 10,000 entries answered to a check of 4 KiB: refused as too large, with what it
// left allocated within the limit and at most twice that on its way.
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

/// A tree of the file `a` and then `files` files `a.00000`, …: each a name git's check keeps,
/// since `a` may come back as a directory, so the check's scratch grows with the tree.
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

// A tree whose check keeps a name for each of its 20,000 entries, answered to a check of 4 KiB:
// refused as too large before the object check reserves its scratch, so the most held at once
// stays within twice the limit, the walk's peak inside a call. Before, the object check took
// 319,984 bytes outside the walk's limit and only the names after it were refused.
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

    // Under a limit that holds the scratch, the tree is read whole.
    let mut check = Check::new(WalkLimits {
        max_bytes: 64 << 20,
    });

    check.root(tip, None).unwrap();
    assert!(matches!(check.step(400), Ok(CheckStep::Look(_))));
    assert_eq!(check.answer(tip, Found::Body(Read::Tree, &body)), Ok(()));
}

// Each allocation of an answer refused in turn: its names, their nodes and the map's runs, the
// names to settle, the queue, the tree's special files, and what the object check holds.
#[test]
fn an_answer_refused_memory_at_any_allocation_is_out_of_memory() {
    let body = wide(3000);
    let tip = ObjectId([3; 20]);
    let refused = refused_in_turn(1, check_of_tree, |check| {
        check.answer(tip, Found::Body(Read::Tree, &body))
    });

    assert!(refused >= 8, "{refused}");
}

/// The check of `wide(3000)` as `[3; 20]` with every name answered (its blobs unread, its
/// directory an empty tree, its `.gitmodules` there where `whole`, missing where not, and
/// answered kept as whole), so the next step settles it.
fn ready_to_settle(whole: bool) -> Check {
    let mut check = check_of_tree();
    let body = wide(3000);
    let empty = encode_tree(&[]).unwrap();
    // The tree's 3,002 names, every one handed out once.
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

// Each allocation of the step that hands out ids, and of the one that settles, refused in
// turn: the ids handed out; the frames, the problem kept, the queue through what is checked,
// and its list.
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

// A verdict the store kept, of a megabyte, handed in to a check of 64 KiB: too large, and what
// it holds within the limit; each allocation of it refused in turn, out of memory.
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

/// The objects a fetch's selection is answered from, the history in it (what any expansion is
/// answered with) and its tag refs' ids, with the stored deltas' bases.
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

/// Six commits with a merge, each tree holding a shared subtree and blobs, each blob after the
/// first stored as a delta of the one before, and a tag of a commit and one of that tag. The
/// first commit, which an incremental fetch has, and the last.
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

/// The step's kind of lookup.
#[derive(Clone, Copy)]
enum Looked {
    Look,
    Commits,
    Trees,
    Tags,
}

/// What the lookup of `kind` finds of `id`, as db.ts answers select.ts.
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

/// Copies `ids` (at most 8) into `into`, which is on the stack: a driver whose allocations
/// are refused must make none of its own. How many.
fn copied(ids: &[ObjectId], into: &mut [ObjectId; 8]) -> usize {
    into[..ids.len()].copy_from_slice(ids);
    ids.len()
}

/// Drives `select` to its end, 8 ids a step, allocating nothing itself.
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

/// Drives `plan` to its end, 8 ids a step, allocating nothing itself.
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

/// Runs a selection of `wants` beyond `common` with each allocation of it refused in turn,
/// until one runs whole: each refusal is out of memory, and breaks the selection. How many
/// were refused.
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

// Each allocation of a clone and of an incremental fetch with include-tag refused in turn: the
// map's runs, the table, the commits' records and parents, the rounds, the levels, the trees'
// names, what is sent and the tags.
#[test]
fn a_selection_refused_memory_at_any_allocation_is_out_of_memory() {
    let (f, first, last) = fetched();
    let clone = selection_refused_in_turn(&f, &[last], &[]);
    let fetch = selection_refused_in_turn(&f, &[last], &[first]);

    assert!(clone >= 60, "{clone}");
    assert!(fetch >= 60, "{fetch}");
}

// Each allocation of a thin pack's plan refused in turn: the plan's own records, its thin
// bases, the chains' depths and the order, the entries handed out.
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
