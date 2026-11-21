//! Reading packs: the ones git makes, and hostile ones whose verdict git gives. The packs the
//! tests build by hand, which need no git, are read in `pack_crafted.rs`.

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
    Entry, Git, NO_LIMITS, Objects, ReadAll, blob_chain, history_with_deltas, lying_pack, read,
    read_all, signed, thin_pack, write_pack,
};
use grove_format::delta::DeltaError;
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{At, BASE_BYTES, Encoding, Limits, ReadError, Reader, Step};
use grove_format::zlib::{ZlibError, deflate};
use std::collections::BTreeMap;

/// Every object read is git's, type and content, and every one of git's was read.
fn assert_same_objects(read: &ReadAll, git: &Objects) {
    let mut ids: Vec<_> = read.objects.keys().collect();
    let mut want: Vec<_> = git.keys().collect();

    ids.sort();
    want.sort();
    assert_eq!(ids, want);

    for (id, o) in &read.objects {
        assert_eq!((o.kind, &o.data), (git[id].0, &git[id].1), "{id}");
    }
}

fn deltas(read: &ReadAll) -> usize {
    read.objects
        .values()
        .filter(|o| o.delta().is_some())
        .count()
}

#[test]
fn reads_a_pack_of_whole_objects() {
    let git = history_with_deltas();
    let read = read(&git.pack(&["main", "v1"], &["--window=0"])).unwrap();

    assert_same_objects(&read, &git.objects());
    assert_eq!(deltas(&read), 0);
}

#[test]
fn reads_ofs_deltas_and_keeps_each_delta_with_its_base() {
    let git = history_with_deltas();
    let objects = git.objects();
    let pack = git.pack(&["main", "v1"], &["--delta-base-offset"]);
    let read = read(&pack).unwrap();

    assert_same_objects(&read, &objects);
    assert_eq!(deltas(&read), Git::deltas_in(&pack));
    assert!(deltas(&read) >= 4);

    for o in read.objects.values() {
        if let Some((base, _, _)) = o.delta() {
            assert!(objects.contains_key(&base));
        }
    }
}

#[test]
fn reads_a_pack_of_ref_deltas_as_git_made_it_asking_for_no_base() {
    let git = history_with_deltas();
    let pack = git.pack(&["main", "v1"], &[]);
    let read = read(&pack).unwrap();

    assert_same_objects(&read, &git.objects());
    assert_eq!(deltas(&read), Git::deltas_in(&pack));
    assert!(read.asked.is_empty());
}

#[test]
fn reads_a_thin_pack_asking_for_the_bases_outside_it() {
    let git = history_with_deltas();
    let objects = git.objects();
    let thin = git.pack(&["main", "^main~1"], &["--thin"]);
    let read = read_all(&thin, &objects, NO_LIMITS).unwrap();

    assert!(
        !read.asked.is_empty(),
        "the thin pack names a base it does not hold"
    );
    assert!(deltas(&read) > 0);

    for (id, o) in &read.objects {
        assert_eq!((o.kind, &o.data), (objects[id].0, &objects[id].1));
    }
}

#[test]
fn refuses_a_thin_pack_whose_bases_the_caller_does_not_have() {
    let git = history_with_deltas();
    let thin = git.pack(&["main", "^main~1"], &["--thin"]);

    // The first base the reader asks for, which is what it says is missing when nobody has it.
    let first = read_all(&thin, &git.objects(), NO_LIMITS).unwrap().asked[0];

    assert_eq!(read(&thin).err(), Some(ReadError::MissingBase(first)));
}

#[test]
fn refuses_a_bad_checksum_something_that_is_not_a_pack_and_another_version() {
    let git = history_with_deltas();
    let pack = git.pack(&["main"], &[]);
    let with = |at: usize, byte: u8| {
        let mut other = pack.clone();

        other[at] = byte;
        other
    };

    assert_eq!(
        read(&with(40, pack[40] ^ 1)).err(),
        Some(ReadError::BadChecksum)
    );
    assert_eq!(
        read(b"not a pack at all, not at all, no").err(),
        Some(ReadError::NotAPack)
    );
    assert_eq!(
        read(&with(7, 4)).err(),
        Some(ReadError::UnsupportedVersion(4))
    );
    assert!(
        read(&signed(&with(7, 3)[..pack.len() - 20])).is_ok(),
        "version 3 reads as 2 does"
    );
}

#[test]
fn checks_every_limit_before_handing_on_any_object() {
    let git = history_with_deltas();
    let pack = git.pack(&["main"], &["--delta-base-offset"]);
    let limits = |max_objects, max_object_bytes, max_total_bytes| Limits {
        max_pack_bytes: usize::MAX,
        max_objects,
        max_object_bytes,
        max_total_bytes,
        max_base_bytes: usize::MAX,
    };
    // `new` does the first pass: an error there comes before the first step.
    let refused = |limits| Reader::new(&pack, limits).err().unwrap();

    // The pack's count, as git wrote it in the header.
    let count = u32::from_be_bytes(pack[8..12].try_into().unwrap());
    // The first entry over 1,000 bytes is the newest big.txt, which git sends whole.
    let big: u64 = git
        .run(&["cat-file", "-s", "main:big.txt"])
        .parse()
        .unwrap();

    assert_eq!(
        refused(limits(3, usize::MAX, u64::MAX)),
        ReadError::TooManyObjects { count, max: 3 }
    );
    assert_eq!(
        refused(limits(1000, 1000, u64::MAX)),
        ReadError::ObjectTooLarge {
            offset: Git::offsets_in(&pack)[&git.id("main:big.txt")],
            size: big,
            max: 1000
        }
    );
    // Over the total at an entry git counts in the pack.
    let ReadError::TotalTooLarge {
        at: At::Entry(offset),
        max: 100_000,
    } = refused(limits(1000, usize::MAX, 100_000))
    else {
        panic!("not over the total at an entry");
    };

    assert!(
        Git::offsets_in(&pack).values().any(|&o| o == offset),
        "{offset}"
    );
}

#[test]
fn refuses_an_entry_that_is_not_the_size_its_header_says_as_git_does() {
    let zlib = |pack: &[u8]| match Reader::new(pack, NO_LIMITS).err() {
        Some(ReadError::Zlib { error, .. }) => error,
        other => panic!("{other:?}"),
    };

    assert_eq!(
        zlib(&lying_pack(1000, b"hi")),
        ZlibError::WrongSize {
            made: 2,
            size: 1000
        }
    );
    assert_eq!(zlib(&lying_pack(1, b"hi")), ZlibError::TooLarge { size: 1 });

    for pack in [lying_pack(1000, b"hi"), lying_pack(1, b"hi")] {
        let git = Git::new();
        let indexed = git.try_bytes(&pack, &["index-pack", "--stdin"]);

        assert!(indexed.is_err(), "git indexed it in {}", git.dir.display());
    }
}

#[test]
fn refuses_every_prefix_of_a_pack_with_an_error_never_a_panic() {
    let git = history_with_deltas();
    let pack = git.pack(&["main~4"], &["--delta-base-offset"]);

    for end in 1..pack.len() {
        let prefix = &pack[..end];
        // The prefix with a checksum that matches, so its entries are read as far as they go.
        // The one of all the entries is the pack itself.
        let signed = signed(prefix);

        assert!(read(prefix).is_err(), "prefix of {end} bytes");
        assert!(
            read(&signed).is_err() || signed == pack,
            "signed prefix of {end} bytes"
        );
    }
}

#[test]
fn reads_300_mutated_packs_to_objects_that_are_their_ids_or_refuses_them_never_panicking() {
    let git = history_with_deltas();
    let original = git.pack(&["main~3"], &["--delta-base-offset"]);
    let objects = git.objects();
    let limits = Limits {
        max_pack_bytes: 1 << 30,
        max_object_bytes: 32 << 20,
        max_objects: 50_000,
        max_total_bytes: 1 << 30,
        max_base_bytes: BASE_BYTES,
    };
    // Where each zlib stream's second byte is. It says only how hard the stream was compressed:
    // after git's 0x78, any of 0x01, 0x5e, 0x9c and 0xda leaves the stream as valid. The
    // reader finds the streams; what it reads of the mutated packs is checked below.
    let levels: Vec<usize> = {
        let mut reader = Reader::new(&original, limits).unwrap();
        let mut levels = Vec::new();

        while let Step::Object(o) = reader.next(&original).unwrap() {
            levels.push(match o.encoding.unwrap() {
                Encoding::Whole(z) => z.start + 1,
                Encoding::Delta(d) => d.z.start + 1,
            });
        }

        levels
    };
    // A fixed sequence, so a failure happens again on the next run: git made the pack with one
    // thread (tests/common), so the pack it mutates is the same each run too.
    let mut seed = 1u64;
    let mut random = |below: usize| {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as usize % below
    };
    let (mut read, mut refused) = (0, 0);

    for _ in 0..300 {
        let mut mutations = Vec::new();

        for _ in 0..1 + random(4) {
            mutations.push(match random(4) {
                // Changes a pack survives: the version, and how hard a stream says it was
                // compressed.
                0 => (7, [2, 3][random(2)]),
                1 => (
                    levels[random(levels.len())],
                    [0x01, 0x5e, 0x9c, 0xda][random(4)],
                ),
                // Any byte of the header and first entries, where the sizes and types are.
                2 => (8 + random(64), random(256) as u8),
                _ => (random(original.len() - 20), random(256) as u8),
            });
        }

        let mut pack = original.clone();

        for &(at, byte) in &mutations {
            pack[at] = byte;
        }

        let pack = signed(&pack[..pack.len() - 20]);

        // A failure leaves the pack and its mutations in a file, named here, to make a test of.
        match std::panic::catch_unwind(|| read_mutated(&pack, &objects, limits)) {
            Ok(true) => read += 1,
            Ok(false) => refused += 1,
            Err(panic) => {
                let saved =
                    std::env::temp_dir().join(format!("grove-mutated-pack-{}", std::process::id()));

                std::fs::write(saved.with_extension("pack"), &pack).unwrap();
                std::fs::write(
                    saved.with_extension("txt"),
                    format!("(offset, byte) written over git's pack: {mutations:?}\n"),
                )
                .unwrap();
                eprintln!(
                    "the failing pack and its mutations: {}.{{pack,txt}}",
                    saved.display()
                );
                std::panic::resume_unwind(panic);
            }
        }
    }

    // Both happen, so each check above was reached.
    assert!(read > 0 && refused > 0, "{read} read, {refused} refused");
}

/// Reads a mutated `pack`, answering its bases from `objects`: true if it is read, false if it
/// is refused. Either may be right; a panic fails the test. What is read is what a pack must
/// make: each object handed on is one git made, its id, type and data as `git cat-file` gave
/// them (a mutation either leaves an object as it was or breaks it), and as many objects as the
/// header counts.
fn read_mutated(pack: &[u8], objects: &Objects, limits: Limits) -> bool {
    let Ok(mut reader) = Reader::new(pack, limits) else {
        return false;
    };
    let mut handed_on = 0;

    loop {
        match reader.next(pack) {
            Ok(Step::Object(o)) => {
                assert_eq!(objects.get(&o.id), Some(&(o.kind, o.data)), "{}", o.id);
                handed_on += 1;
            }
            Ok(Step::NeedBase(id)) => {
                let answered = match objects.get(&id) {
                    Some((kind, data)) => reader.give_base(*kind, data),
                    None => reader.no_base(),
                };

                // The answer may fail the read (a base over a limit); the next step says so
                // again.
                if answered.is_err() {
                    assert_eq!(reader.next(pack).err(), answered.err());
                    return false;
                }
            }
            Ok(Step::Done(count)) => {
                assert_eq!(handed_on, count);
                return true;
            }
            Err(_) => return false,
        }
    }
}

/// What `git index-pack --stdin --fix-thin` says of `pack` in a repository that has `has`, and
/// the repository, which a failing test keeps.
fn git_fixes_thin(pack: &[u8], has: &[u8]) -> (Result<(), String>, Git) {
    let git = Git::new();

    git.bytes(has, &["hash-object", "-w", "--stdin"]);

    let fixed = git
        .try_bytes(pack, &["index-pack", "--stdin", "--fix-thin"])
        .map(|_| ());

    (fixed, git)
}

#[test]
fn reads_a_thin_pack_whose_first_delta_needs_a_base_a_later_one_makes_as_git_does() {
    let blobs = blob_chain(4);
    let outside = BTreeMap::from([(blobs[0].0, (ObjectType::Blob, blobs[0].1.clone()))]);
    let ids = |is: &[usize]| is.iter().map(|&i| blobs[i].0).collect::<Vec<_>>();

    // [made, order asked, order handed on]
    let cases: [(&[usize], &[usize], &[usize]); 3] = [
        (&[2, 1], &[1, 0], &[1, 2]),
        (&[1, 2], &[0], &[1, 2]),
        (&[3, 2, 1], &[2, 1, 0], &[1, 2, 3]),
    ];

    for (made, asked, order) in cases {
        let pack = thin_pack(&blobs, made);
        let read = read_all(&pack, &outside, NO_LIMITS).unwrap();

        assert_eq!(read.asked, ids(asked), "{made:?}");
        assert_eq!(read.order, ids(order), "{made:?}");
        let (fixed, _git) = git_fixes_thin(&pack, &blobs[0].1);

        assert_eq!(fixed, Ok(()), "{made:?}");

        // Without a: refused, by git and here, for the first base the caller lacked.
        let (fixed, git) = git_fixes_thin(&pack, b"other");

        assert!(
            fixed.is_err(),
            "{made:?}: git fixed it in {}",
            git.dir.display()
        );
        assert_eq!(
            read_all(&pack, &BTreeMap::new(), NO_LIMITS).err(),
            Some(ReadError::MissingBase(ids(&asked[..1])[0])),
            "{made:?}"
        );
    }
}

#[test]
fn refuses_a_delta_of_fewer_than_4_bytes_as_git_does() {
    let hello = hash(ObjectType::Blob, b"hello");
    let (blob, delta) = (deflate(b"hello").unwrap(), deflate(&[5, 0]).unwrap());
    let pack = write_pack(
        &[
            Entry::Whole {
                id: hello,
                kind: ObjectType::Blob,
                size: 5,
                z: &blob,
            },
            Entry::Delta {
                id: hash(ObjectType::Blob, b""),
                base: hello,
                size: 2,
                z: &delta,
            },
        ],
        true,
    );
    let git = Git::new().try_bytes(&pack, &["index-pack", "--stdin"]);

    assert!(
        git.as_ref()
            .is_err_and(|e| e.contains("failed to apply delta")),
        "{git:?}"
    );
    // After the header, the blob's 1-byte entry header and its stream.
    assert_eq!(
        read(&pack).err(),
        Some(ReadError::Delta {
            offset: 13 + blob.len(),
            error: DeltaError::TooShort { len: 2 }
        })
    );
}

/// A pack of one empty blob whose entry header is `header`.
fn empty_blob_with_header(header: &[u8]) -> Vec<u8> {
    let body = [b"PACK\0\0\0\x02\0\0\0\x01", header, &deflate(b"").unwrap()].concat();

    signed(&body)
}

/// What git makes of `pack`: whether `git index-pack --stdin` takes it, and then whether
/// `git cat-file -p` reads `id` back.
fn git_indexes_and_reads(pack: &[u8], id: ObjectId) -> GitRead {
    let git = Git::new();
    let indexed = git.try_bytes(pack, &["index-pack", "--stdin"]).map(|_| ());
    let read = indexed
        .clone()
        .and_then(|()| git.try_bytes(b"", &["cat-file", "-p", &id.to_hex()]))
        .map(|_| ());

    GitRead { indexed, read, git }
}

/// What `git index-pack` and then `git cat-file` said of a pack: each `Err` holds git's exit
/// status and stderr. It holds the repository, so a test whose assertion about it fails leaves
/// the repository, and the pack, where the message says.
struct GitRead {
    indexed: Result<(), String>,
    read: Result<(), String>,
    git: Git,
}

impl GitRead {
    /// Whether git indexed the pack, and whether it read the object back.
    fn verdict(&self) -> (bool, bool) {
        (self.indexed.is_ok(), self.read.is_ok())
    }
}

impl std::fmt::Display for GitRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "index-pack: {:?}; cat-file: {:?}; the pack is {}",
            self.indexed,
            self.read,
            self.git.dir.join("last-input").display()
        )
    }
}

#[test]
fn reads_an_entry_size_padded_to_9_bytes_and_refuses_10_as_git_reads_them_back() {
    let empty = hash(ObjectType::Blob, b"");
    // Type 3, size 0: the first byte, then bytes that add no bits, then the last.
    let padded = |len: usize| [&[0xb0][..], &vec![0x80; len - 2], &[0]].concat();

    for len in [2, 8, 9] {
        let pack = empty_blob_with_header(&padded(len));

        let git = git_indexes_and_reads(&pack, empty);

        assert_eq!(git.verdict(), (true, true), "{len}: {git}");
        assert_eq!(read(&pack).unwrap().order, [empty], "{len}");
    }

    // git's index-pack takes these, but git cannot read the object back ("bad object header"),
    // so a store that took them would hold an object git cannot serve.
    for len in [10, 12] {
        let pack = empty_blob_with_header(&padded(len));

        let git = git_indexes_and_reads(&pack, empty);

        assert_eq!(git.verdict(), (true, false), "{len}: {git}");
        assert_eq!(
            read(&pack).err(),
            Some(ReadError::NumberTooLong { offset: 12 }),
            "{len}"
        );
    }
}

/// A pack of the blob "hello" and a ref-delta on it that makes "hello, world" with its two
/// sizes written as `base_size` and `result_size`.
fn hello_world_with_sizes(base_size: &[u8], result_size: &[u8]) -> Vec<u8> {
    hello_and_delta(base_size, result_size, b", world")
}

/// A pack of the blob "hello" and a ref-delta on it that makes "hello" and then `tail`, with its
/// two sizes written as `base_size` and `result_size`: a copy of the 5 bytes, then `tail` in
/// inserts of at most 127 bytes.
fn hello_and_delta(base_size: &[u8], result_size: &[u8], tail: &[u8]) -> Vec<u8> {
    let hello = hash(ObjectType::Blob, b"hello");
    let inserts: Vec<u8> = tail
        .chunks(127)
        .flat_map(|chunk| [&[chunk.len() as u8][..], chunk].concat())
        .collect();
    let delta = [base_size, result_size, &[0x90, 5], &inserts].concat();
    let result = [&b"hello"[..], tail].concat();
    let (blob, z) = (deflate(b"hello").unwrap(), deflate(&delta).unwrap());

    write_pack(
        &[
            Entry::Whole {
                id: hello,
                kind: ObjectType::Blob,
                size: 5,
                z: &blob,
            },
            Entry::Delta {
                id: hash(ObjectType::Blob, &result),
                base: hello,
                size: delta.len(),
                z: &z,
            },
        ],
        false,
    )
}

/// `value` (under 128) in `len` bytes: the bytes after the first add no bits.
fn padded(value: u8, len: usize) -> Vec<u8> {
    match len {
        1 => vec![value],
        _ => [&[value | 0x80][..], &vec![0x80; len - 2], &[0]].concat(),
    }
}

/// What git reads back of the object `id` in `pack`, which `git index-pack` must take: the size
/// `git cat-file -s` gives and whether `git cat-file blob` gives `content`, on each of `runs`
/// runs. A size git reads wrongly by chance would show as more than one answer.
fn git_reads_back(pack: &[u8], id: ObjectId, content: &[u8], runs: usize) -> Vec<(String, bool)> {
    let git = Git::new();

    git.bytes(pack, &["index-pack", "--stdin"]);

    (0..runs)
        .map(|_| {
            let size = git.try_bytes(b"", &["cat-file", "-s", &id.to_hex()]);
            let blob = git.try_bytes(b"", &["cat-file", "blob", &id.to_hex()]);

            (
                size.map_or_else(|e| e, |s| String::from_utf8(s).unwrap().trim().to_owned()),
                blob.is_ok_and(|b| b == content),
            )
        })
        .collect()
}

// git reads a delta's two sizes back from its first 20 bytes alone (`get_size_from_delta`), and
// its index-pack takes them however long. These are the cases on either side of the crate's rule,
// a size of at most 10 bytes, each with an answer git gives the same way on every run; a base's
// size of 20 bytes or more, past which git reads outside its buffer, is left out: git's answer is
// undefined there, and the crate refuses it as it refuses 11 (`delta.rs`'s tests).
#[test]
fn reads_a_deltas_sizes_of_up_to_10_bytes_and_refuses_more_as_git_reads_them_back() {
    let tail_300: Vec<u8> = (0..295u32).map(|i| (i * 7 + 3) as u8).collect();
    // The base's size in `a` bytes and the result's in `b`; what `git cat-file -s` says; whether
    // the crate reads the pack. 300 is [0xac, 0x02]; 12 fits one byte.
    let cases: [(usize, usize, &[u8], &str, bool); 7] = [
        (1, 1, b", world", "12", true),
        (10, 1, b", world", "12", true),
        (1, 10, b", world", "12", true),
        (10, 10, b", world", "12", true),
        (11, 1, b", world", "12", false),
        (19, 1, b", world", "12", false),
        (19, 2, &tail_300, "44", false),
    ];

    for (a, b, tail, git_size, read_by_crate) in cases {
        let content = [&b"hello"[..], tail].concat();
        let result_size = match b {
            2 => vec![0xac, 0x02],
            _ => padded(content.len() as u8, b),
        };
        let pack = hello_and_delta(&padded(5, a), &result_size, tail);
        let id = hash(ObjectType::Blob, &content);
        let git = git_reads_back(&pack, id, &content, 5);

        assert_eq!(git, vec![(String::from(git_size), true); 5], "{a} and {b}");

        // Everything the crate reads, git reads back rightly: its size, every time.
        let right = git_size == content.len().to_string();

        assert!(right || !read_by_crate, "{a} and {b}");

        match read(&pack) {
            Ok(r) => assert!(read_by_crate && r.objects.contains_key(&id), "{a} and {b}"),
            Err(e) => assert!(
                !read_by_crate
                    && matches!(
                        e,
                        ReadError::Delta {
                            error: DeltaError::PaddedSize,
                            ..
                        }
                    ),
                "{a} and {b}: {e:?}"
            ),
        }
    }
}

#[test]
fn refuses_a_deltas_size_with_a_bit_past_the_64th_as_git_does() {
    let world = hash(ObjectType::Blob, b"hello, world");
    // The base's size 5 with bit 64 set, in the tenth byte: git refuses it as an overflow
    // ("size_t overflow"). A bit past it is in an eleventh byte, which the crate refuses as a
    // size of more than 10 bytes, and which git shifts by more than 64 bits, which C leaves
    // undefined.
    let bit_64 = [&[0x85][..], &[0x80; 8], &[0x02]].concat();
    let pack = hello_world_with_sizes(&bit_64, &[12]);

    let git = git_indexes_and_reads(&pack, world);

    assert_eq!(git.verdict(), (false, false), "{git}");
    assert!(
        matches!(
            read(&pack).err(),
            Some(ReadError::Delta {
                error: DeltaError::SizeTooLong,
                ..
            })
        ),
        "{bit_64:x?}"
    );
}

#[test]
fn refuses_an_ofs_delta_distance_of_8_or_9_bytes_as_git_does() {
    let blob = deflate(b"hello").unwrap();
    let delta = [&[5, 12, 0x90, 5, 7][..], b", world"].concat();

    // 8 bytes make a distance past the pack's start; 9 are more than this reads.
    for (len, want) in [
        (
            8,
            ReadError::BaseBeforePack {
                offset: 13 + blob.len(),
            },
        ),
        (
            9,
            ReadError::NumberTooLong {
                offset: 13 + blob.len(),
            },
        ),
    ] {
        let distance = [&vec![0x80; len - 1][..], &[0]].concat();
        let body = [
            &b"PACK\0\0\0\x02\0\0\0\x02\x35"[..],
            &blob,
            &[0x60 | delta.len() as u8],
            &distance,
            &deflate(&delta).unwrap(),
        ]
        .concat();
        let pack = signed(&body);

        let git = Git::new();
        let indexed = git.try_bytes(&pack, &["index-pack", "--stdin"]);

        assert!(
            indexed.is_err(),
            "{len}: git indexed it in {}",
            git.dir.display()
        );
        assert_eq!(read(&pack).err(), Some(want), "{len}");
    }
}

#[test]
fn refuses_an_ofs_delta_distance_of_0_while_reading_its_header_as_git_does() {
    let blob = deflate(b"hello").unwrap();
    let delta = [&[5, 12, 0x90, 5, 7][..], b", world"].concat();
    // The delta's base would be the delta itself.
    let body = [
        &b"PACK\0\0\0\x02\0\0\0\x02\x35"[..],
        &blob,
        &[0x60 | delta.len() as u8, 0],
        &deflate(&delta).unwrap(),
    ]
    .concat();
    let pack = signed(&body);
    let git = Git::new().try_bytes(&pack, &["index-pack", "--stdin"]);

    assert!(
        git.as_ref()
            .is_err_and(|e| e.contains("delta base offset is out of bound")),
        "{git:?}"
    );
    // Refused by the first pass, before any object is handed on.
    assert_eq!(
        Reader::new(&pack, NO_LIMITS).err(),
        Some(ReadError::DeltaOnItself {
            offset: 13 + blob.len()
        })
    );
}

#[test]
fn refuses_bytes_between_the_last_entry_and_the_checksum_as_git_does_saying_where() {
    let git = history_with_deltas();
    let pack = git.pack(&["main~4"], &[]);
    let with_junk = signed(&[&pack[..pack.len() - 20], b"x"].concat());

    // git reads the checksum where the entries end, so to it the pack's checksum is wrong.
    assert!(
        Git::new()
            .try_bytes(&with_junk, &["index-pack", "--stdin"])
            .is_err_and(|e| e.contains("SHA1 mismatch")),
    );
    assert_eq!(
        read(&with_junk).err(),
        Some(ReadError::Junk {
            offset: pack.len() - 20
        })
    );
}

/// A pack of one empty blob whose zlib stream is padded with `blocks` empty stored blocks, which
/// inflate to nothing: 44 bytes, and 5 for each block.
fn empty_blob_padded(blocks: usize) -> Vec<u8> {
    let stream = [
        &[0x78, 0x01][..],
        &[0x00, 0x00, 0x00, 0xff, 0xff].repeat(blocks),
        // The last block, empty too, then the Adler-32 of nothing.
        &[0x01, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01],
    ]
    .concat();

    signed(&[&b"PACK\0\0\0\x02\0\0\0\x01\x30"[..], &stream].concat())
}

#[test]
fn refuses_a_pack_over_its_own_length_before_its_checksum_however_little_it_makes() {
    // 200,000 empty blocks: a pack of 1,000,044 bytes that makes one empty blob, which git
    // indexes and reads.
    let pack = empty_blob_padded(200_000);
    let empty = hash(ObjectType::Blob, b"");
    let at = Limits {
        max_pack_bytes: 1_000_044,
        max_objects: 1,
        max_object_bytes: 0,
        max_total_bytes: 0,
        max_base_bytes: 0,
    };
    let over = Limits {
        max_pack_bytes: 1_000_043,
        ..at
    };
    let refused = Some(ReadError::PackTooLarge {
        len: 1_000_044,
        max: 1_000_043,
    });
    // The same pack with its checksum broken: refused for its length all the same, so the
    // length was checked before the pack was hashed.
    let mut broken = pack.clone();

    *broken.last_mut().unwrap() ^= 1;

    assert_eq!(pack.len(), 1_000_044);
    let git = git_indexes_and_reads(&pack, empty);

    assert_eq!(git.verdict(), (true, true), "{git}");
    assert_eq!(
        read_all(&pack, &BTreeMap::new(), at).unwrap().order,
        [empty]
    );
    assert_eq!(Reader::new(&pack, over).err(), refused);
    assert_eq!(Reader::new(&broken, over).err(), refused);
}
