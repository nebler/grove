//! Reading packs: the ones git makes, and the hostile ones a pusher could send instead.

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

use common::{Git, NO_LIMITS, ReadAll, history_with_deltas, read_all, write_pack};
use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    BASE_BYTES, Delta, Encoding, Entry, Limits, Object, ReadError, Reader, Step,
};
use grove_format::zlib::{ZlibError, deflate};
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;

type Objects = BTreeMap<ObjectId, (ObjectType, Vec<u8>)>;

/// A pack read with no base outside it and no limits.
fn read(pack: &[u8]) -> Result<ReadAll, ReadError> {
    read_all(pack, &BTreeMap::new(), NO_LIMITS)
}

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
fn reads_ref_deltas() {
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
fn reads_an_empty_pack_as_no_objects() {
    let mut reader = Reader::new(Vec::new(), NO_LIMITS).unwrap();

    assert_eq!(reader.next(), Ok(Step::Done(0)));
}

#[test]
fn checks_every_limit_before_handing_on_any_object() {
    let git = history_with_deltas();
    let pack = git.pack(&["main"], &["--delta-base-offset"]);
    let limits = |max_objects, max_object_bytes, max_total_bytes| Limits {
        max_objects,
        max_object_bytes,
        max_total_bytes,
        max_base_bytes: usize::MAX,
    };
    // `new` does the first pass: an error there comes before the first step.
    let refused = |limits| Reader::new(pack.clone(), limits).err().unwrap();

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
    assert_eq!(
        refused(limits(1000, usize::MAX, 100_000)),
        ReadError::TotalTooLarge { max: 100_000 }
    );
}

/// A pack whose one blob entry says `size` and holds `content`.
fn lying_pack(size: usize, content: &[u8]) -> Vec<u8> {
    let z = deflate(content).unwrap();
    let blob = Entry::Whole {
        id: ObjectId::ZERO,
        kind: ObjectType::Blob,
        size,
        z: &z,
    };

    write_pack(&[blob], true)
}

#[test]
fn refuses_an_entry_that_is_not_the_size_its_header_says_as_git_does() {
    let zlib = |pack: &[u8]| match Reader::new(pack.to_vec(), NO_LIMITS).err() {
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
        assert!(
            Git::new()
                .try_bytes(&pack, &["index-pack", "--stdin"])
                .is_err()
        );
    }
}

#[test]
fn refuses_a_header_over_the_per_file_limit_before_inflating_anything() {
    let limits = Limits {
        max_object_bytes: 32 << 20,
        ..NO_LIMITS
    };
    // 4 GB claimed, and a stream of 2 bytes: refused for the claim, not the stream.
    let pack = lying_pack(4_000_000_000, b"hi");

    assert_eq!(
        Reader::new(pack.clone(), limits).err(),
        Some(ReadError::ObjectTooLarge {
            offset: 12,
            size: 4_000_000_000,
            max: 32 << 20
        })
    );
}

/// A git varint, 7 bits a byte, lowest first. A `u64`, as a pack's sizes are: what one claims
/// need not fit a 32-bit `usize`.
fn varint(mut n: u64) -> Vec<u8> {
    let mut out = Vec::new();

    while n >= 0x80 {
        out.push((n & 0x7f) as u8 | 0x80);
        n >>= 7;
    }

    out.push(n as u8);
    out
}

/// A delta that copies all of a base of `base` bytes (at most 64 KiB) and adds `extra`.
fn append_delta(base: usize, extra: &[u8]) -> Vec<u8> {
    let copy: &[u8] = &[0x80 | 0x10 | 0x20, base as u8, (base >> 8) as u8];
    let copy = if base > 0 { copy } else { &[] };

    [
        &varint(base as u64)[..],
        &varint((base + extra.len()) as u64),
        copy,
        &[extra.len() as u8],
        extra,
    ]
    .concat()
}

#[test]
fn resolves_8000_ref_deltas_in_a_chain_each_right_after_its_base_whatever_their_order() {
    let mut data = b"x".to_vec();
    let mut chain = vec![hash(ObjectType::Blob, &data)];
    let mut zs = vec![deflate(&data).unwrap()];

    for _ in 0..8000 {
        zs.push(deflate(&append_delta(data.len(), b"y")).unwrap());
        data.push(b'y');
        chain.push(hash(ObjectType::Blob, &data));
    }

    let mut entries = vec![Entry::Whole {
        id: chain[0],
        kind: ObjectType::Blob,
        size: 1,
        z: &zs[0],
    }];

    for i in 1..zs.len() {
        // The delta's size is its own, as git's header says.
        let size = append_delta(i, b"y").len();

        entries.push(Entry::Delta {
            id: chain[i],
            base: chain[i - 1],
            size,
            z: &zs[i],
        });
    }

    let in_order = read(&write_pack(&entries, false)).unwrap();

    entries[1..].reverse();
    entries.rotate_left(1);

    let last_first = read(&write_pack(&entries, false)).unwrap();

    assert_eq!(in_order.order, chain);
    assert_eq!(last_first.order, chain);
}

#[test]
fn asks_for_the_base_a_chain_of_deltas_starts_from_and_refuses_it_if_missing() {
    let (a, b, c) = (b"x".to_vec(), b"xy".to_vec(), b"xyy".to_vec());
    let [a_id, b_id, c_id] = [&a, &b, &c].map(|data| hash(ObjectType::Blob, data));
    let (b_delta, c_delta) = (append_delta(1, b"y"), append_delta(2, b"y"));
    let (b_z, c_z) = (deflate(&b_delta).unwrap(), deflate(&c_delta).unwrap());
    // b is a delta of a, which is not in the pack; c is a delta of b.
    let pack = write_pack(
        &[
            Entry::Delta {
                id: b_id,
                base: a_id,
                size: b_delta.len(),
                z: &b_z,
            },
            Entry::Delta {
                id: c_id,
                base: b_id,
                size: c_delta.len(),
                z: &c_z,
            },
        ],
        false,
    );
    let outside = BTreeMap::from([(a_id, (ObjectType::Blob, a))]);
    let read_with_a = read_all(&pack, &outside, NO_LIMITS).unwrap();

    assert_eq!(read_with_a.asked, [a_id]);
    assert_eq!(read_with_a.order, [b_id, c_id]);
    assert_eq!(read(&pack).err(), Some(ReadError::MissingBase(a_id)));
}

#[test]
fn refuses_deltas_of_each_other() {
    let delta = append_delta(1, b"y");
    let z = deflate(&delta).unwrap();
    let (d, e) = (ObjectId([4; 20]), ObjectId([5; 20]));
    let size = delta.len();
    let cycle = [
        Entry::Delta {
            id: d,
            base: e,
            size,
            z: &z,
        },
        Entry::Delta {
            id: e,
            base: d,
            size,
            z: &z,
        },
    ];

    // Neither base is ever made: each is asked for outside, and nobody has them.
    assert_eq!(
        read(&write_pack(&cycle, false)).err(),
        Some(ReadError::MissingBase(e))
    );
}

#[test]
fn refuses_an_ofs_delta_whose_base_is_no_entry() {
    let blob = deflate(b"x").unwrap();
    let delta = append_delta(1, b"y");
    let z = deflate(&delta).unwrap();
    let whole = Entry::Whole {
        id: ObjectId::ZERO,
        kind: ObjectType::Blob,
        size: 1,
        z: &blob,
    };
    let mut body = write_pack(&[whole], true);

    body.truncate(body.len() - 20);
    body[11] = 2;
    // An ofs-delta whose base is 1 byte after the blob's start: inside it, where no entry
    // starts.
    body.extend([0x60 | delta.len() as u8, (body.len() - 13) as u8]);
    body.extend(&z);

    // The delta starts after the header, the blob's 1-byte entry header and its stream.
    assert_eq!(
        read(&signed(&body)).err(),
        Some(ReadError::Unresolved {
            offset: 13 + blob.len(),
            deltas: 1
        })
    );
}

/// `body` with the SHA-1 of it after it, as a pack ends.
fn signed(body: &[u8]) -> Vec<u8> {
    [body, &Sha1::digest(body)].concat()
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
        max_object_bytes: 32 << 20,
        max_objects: 50_000,
        max_total_bytes: 1 << 30,
        max_base_bytes: BASE_BYTES,
    };
    // Where each zlib stream's second byte is. It says only how hard the stream was compressed:
    // after git's 0x78, any of 0x01, 0x5e, 0x9c and 0xda leaves the stream as valid. The
    // reader finds the streams; what it reads of the mutated packs is checked below.
    let levels: Vec<usize> = {
        let mut reader = Reader::new(original.clone(), limits).unwrap();
        let mut levels = Vec::new();

        while let Step::Object(o) = reader.next().unwrap() {
            levels.push(match o.encoding.unwrap() {
                Encoding::Whole(z) => z.start + 1,
                Encoding::Delta(d) => d.z.start + 1,
            });
        }

        levels
    };
    // A fixed sequence, so a failure happens again on the next run.
    let mut seed = 1u64;
    let mut random = |below: usize| {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as usize % below
    };
    let (mut read, mut refused) = (0, 0);

    for _ in 0..300 {
        let mut pack = original.clone();

        for _ in 0..1 + random(4) {
            match random(4) {
                // Changes a pack survives: the version, and how hard a stream says it was
                // compressed.
                0 => pack[7] = [2, 3][random(2)],
                1 => pack[levels[random(levels.len())]] = [0x01, 0x5e, 0x9c, 0xda][random(4)],
                // Any byte of the header and first entries, where the sizes and types are.
                2 => pack[8 + random(64)] = random(256) as u8,
                _ => pack[random(original.len() - 20)] = random(256) as u8,
            }
        }

        // Read or refused, either may be right; a panic fails the test. What is read is what
        // a pack must make: each object's id is the hash of its type and data, and as many
        // objects as the header counts.
        let Ok(mut reader) = Reader::new(signed(&pack[..pack.len() - 20]), limits) else {
            refused += 1;
            continue;
        };
        let mut handed_on = 0;

        loop {
            match reader.next() {
                Ok(Step::Object(o)) => {
                    assert_eq!(o.id, hash(o.kind, &o.data));
                    handed_on += 1;
                }
                Ok(Step::NeedBase(id)) => match objects.get(&id) {
                    Some((kind, data)) => reader.give_base(*kind, data.clone()),
                    None => reader.no_base(),
                },
                Ok(Step::Done(count)) => {
                    assert_eq!(handed_on, count);
                    read += 1;
                    break;
                }
                Err(_) => {
                    refused += 1;
                    break;
                }
            }
        }
    }

    // Both happen, so each check above was reached.
    assert!(read > 0 && refused > 0, "{read} read, {refused} refused");
}

#[test]
fn refuses_delta_bases_over_256_mib_held_at_once() {
    // 9 blobs of 30 MiB, then a delta of each: all 9 wait to be held at once.
    let size = 30 << 20;
    let blob = deflate(&vec![0; size]).unwrap();
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let z = deflate(&delta).unwrap();
    let ids: Vec<ObjectId> = (0..9u8).map(|i| ObjectId([i; 20])).collect();
    let mut entries = Vec::new();

    for &id in &ids {
        entries.push(Entry::Whole {
            id,
            kind: ObjectType::Blob,
            size,
            z: &blob,
        });
    }

    for &id in &ids {
        entries.push(Entry::Delta {
            id: ObjectId([0xff; 20]),
            base: id,
            size: delta.len(),
            z: &z,
        });
    }

    // Written as ofs-deltas: the 9 blobs are the same object, but at 9 offsets.
    let pack = write_pack(&entries, true);

    assert!(9 * size > BASE_BYTES);
    assert_eq!(
        read_all(&pack, &BTreeMap::new(), base_bound(BASE_BYTES)).err(),
        Some(ReadError::BasesTooLarge { max: BASE_BYTES })
    );
}

/// Blobs "x", "xy", "xyy" and so on: each the one before it and a "y".
fn blob_chain(n: usize) -> Vec<(ObjectId, Vec<u8>)> {
    (1..=n)
        .map(|len| {
            let data = [&b"x"[..], &b"y".repeat(len - 1)].concat();

            (hash(ObjectType::Blob, &data), data)
        })
        .collect()
}

/// A thin pack of ref-deltas, entry `i` making `blobs[made[i]]` from the blob before it.
fn thin_pack(blobs: &[(ObjectId, Vec<u8>)], made: &[usize]) -> Vec<u8> {
    let deltas: Vec<Vec<u8>> = made
        .iter()
        .map(|&i| append_delta(blobs[i - 1].1.len(), b"y"))
        .collect();
    let zs: Vec<Vec<u8>> = deltas.iter().map(|d| deflate(d).unwrap()).collect();
    let entries: Vec<Entry<'_>> = made
        .iter()
        .zip(deltas.iter().zip(&zs))
        .map(|(&i, (delta, z))| Entry::Delta {
            id: blobs[i].0,
            base: blobs[i - 1].0,
            size: delta.len(),
            z,
        })
        .collect();

    write_pack(&entries, false)
}

/// What `git index-pack --stdin --fix-thin` says of `pack` in a repository that has `has`.
fn git_fixes_thin(pack: &[u8], has: &[u8]) -> Result<(), String> {
    let git = Git::new();

    git.bytes(has, &["hash-object", "-w", "--stdin"]);
    git.try_bytes(pack, &["index-pack", "--stdin", "--fix-thin"])
        .map(|_| ())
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
        assert_eq!(git_fixes_thin(&pack, &blobs[0].1), Ok(()), "{made:?}");

        // Without a: refused, by git and here, for the first base the caller lacked.
        assert!(git_fixes_thin(&pack, b"other").is_err(), "{made:?}");
        assert_eq!(
            read_all(&pack, &BTreeMap::new(), NO_LIMITS).err(),
            Some(ReadError::MissingBase(ids(&asked[..1])[0])),
            "{made:?}"
        );
    }
}

#[test]
fn asks_once_for_a_base_two_deltas_need_though_the_caller_lacks_it() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1, 1]);
    let mut reader = Reader::new(pack.clone(), NO_LIMITS).unwrap();

    assert_eq!(reader.next(), Ok(Step::NeedBase(blobs[0].0)));
    reader.no_base();
    assert_eq!(reader.next(), Err(ReadError::MissingBase(blobs[0].0)));
}

/// A thin pack of three ref-deltas, each making "x" from its own 1 MiB base outside the pack,
/// and those bases. The first pass charges each delta 6 bytes and its result 1: 21 in all.
fn three_deltas_on_1_mib_bases() -> (Vec<u8>, Objects) {
    let size = 1 << 20;
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let z = deflate(&delta).unwrap();
    let bases: Objects = (0..3u8)
        .map(|i| {
            let data = vec![i; size];

            (hash(ObjectType::Blob, &data), (ObjectType::Blob, data))
        })
        .collect();
    let entries: Vec<Entry<'_>> = bases
        .keys()
        .map(|&base| Entry::Delta {
            id: hash(ObjectType::Blob, b"x"),
            base,
            size: delta.len(),
            z: &z,
        })
        .collect();

    (write_pack(&entries, false), bases)
}

#[test]
fn counts_the_bases_the_caller_gives_against_the_same_budget() {
    let (pack, bases) = three_deltas_on_1_mib_bases();
    let limits = |max| Limits {
        max_total_bytes: max,
        ..NO_LIMITS
    };

    assert_eq!(
        read_all(&pack, &bases, limits(21)).err(),
        Some(ReadError::TotalTooLarge { max: 21 })
    );
    assert!(read_all(&pack, &bases, limits(21 + 3 * (1 << 20))).is_ok());
    assert_eq!(Reader::new(pack.clone(), NO_LIMITS).unwrap().charged(), 21);
}

/// A blob of `size` copies of `byte`, its zlib stream, and a delta on it that makes "x": the
/// delta's size and its zlib stream.
fn blob_and_delta(size: usize, byte: u8) -> (Vec<u8>, Vec<u8>, (usize, Vec<u8>)) {
    let data = vec![byte; size];
    let delta = [&varint(size as u64)[..], &varint(1), &[1, b'x']].concat();
    let (z, delta_z) = (deflate(&data).unwrap(), deflate(&delta).unwrap());

    (data, z, (delta.len(), delta_z))
}

/// The limits with only `max_base_bytes` set.
fn base_bound(max_base_bytes: usize) -> Limits {
    Limits {
        max_base_bytes,
        ..NO_LIMITS
    }
}

#[test]
fn holds_a_base_exactly_at_the_bound_and_refuses_one_byte_more() {
    let (data, z, delta) = blob_and_delta(1000, 0);
    let id = hash(ObjectType::Blob, &data);
    let pack = write_pack(
        &[
            Entry::Whole {
                id,
                kind: ObjectType::Blob,
                size: 1000,
                z: &z,
            },
            Entry::Delta {
                id: ObjectId::ZERO,
                base: id,
                size: delta.0,
                z: &delta.1,
            },
        ],
        true,
    );

    assert!(read_all(&pack, &BTreeMap::new(), base_bound(1000)).is_ok());
    assert_eq!(
        read_all(&pack, &BTreeMap::new(), base_bound(999)).err(),
        Some(ReadError::BasesTooLarge { max: 999 })
    );
}

#[test]
fn holds_and_counts_a_base_once_for_each_way_it_is_named() {
    let (data, z, delta) = blob_and_delta(1000, 0);
    let id = hash(ObjectType::Blob, &data);
    // The writer knows the blob by a made-up id, so the delta on it by that id is an ofs-delta
    // and the one on its real id a ref-delta.
    let made_up = ObjectId([1; 20]);
    let delta_on = |base| Entry::Delta {
        id: ObjectId::ZERO,
        base,
        size: delta.0,
        z: &delta.1,
    };
    let blob = Entry::Whole {
        id: made_up,
        kind: ObjectType::Blob,
        size: 1000,
        z: &z,
    };
    let pack = write_pack(&[blob, delta_on(made_up), delta_on(id)], true);

    assert!(read_all(&pack, &BTreeMap::new(), base_bound(2000)).is_ok());
    assert_eq!(
        read_all(&pack, &BTreeMap::new(), base_bound(1999)).err(),
        Some(ReadError::BasesTooLarge { max: 1999 })
    );
}

#[test]
fn holds_an_entry_the_pack_holds_twice_once_and_releases_it_once() {
    let (x, x_z, delta) = blob_and_delta(1000, 0);
    let (y, y_z, _) = blob_and_delta(1000, 1);
    let [x_id, y_id] = [&x, &y].map(|data| hash(ObjectType::Blob, data));
    let whole = |id, z| Entry::Whole {
        id,
        kind: ObjectType::Blob,
        size: 1000,
        z,
    };
    let delta_on = |base| Entry::Delta {
        id: ObjectId::ZERO,
        base,
        size: delta.0,
        z: &delta.1,
    };
    // Ref-deltas on x's id, after x twice; then y and a delta on it, which fits only if x was
    // released, and released once (twice would wrap the count of bytes held).
    let pack = write_pack(
        &[
            whole(x_id, &x_z),
            whole(x_id, &x_z),
            delta_on(x_id),
            delta_on(x_id),
            whole(y_id, &y_z),
            delta_on(y_id),
        ],
        false,
    );

    assert!(read_all(&pack, &BTreeMap::new(), base_bound(1000)).is_ok());
}

#[test]
fn releases_each_base_after_its_last_delta() {
    // 12 blobs of 30 MiB, each followed by a delta on it: 360 MiB of bases in all, but one at
    // a time.
    let size = 30 << 20;
    let (_, z, delta) = blob_and_delta(size, 0);
    let mut entries = Vec::new();

    for i in 0..12u8 {
        entries.push(Entry::Whole {
            id: ObjectId([i; 20]),
            kind: ObjectType::Blob,
            size,
            z: &z,
        });
        entries.push(Entry::Delta {
            id: ObjectId::ZERO,
            base: ObjectId([i; 20]),
            size: delta.0,
            z: &delta.1,
        });
    }

    assert!(12 * size > BASE_BYTES);
    assert!(
        read_all(
            &write_pack(&entries, true),
            &BTreeMap::new(),
            base_bound(BASE_BYTES)
        )
        .is_ok()
    );
}

#[test]
fn refuses_a_base_that_is_not_the_object_asked_for() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1]);
    let mut reader = Reader::new(pack.clone(), NO_LIMITS).unwrap();
    let wrong = (ObjectType::Blob, b"z".to_vec());

    assert_eq!(reader.next(), Ok(Step::NeedBase(blobs[0].0)));
    reader.give_base(wrong.0, wrong.1.clone());
    assert_eq!(
        reader.next(),
        Err(ReadError::WrongBase {
            asked: blobs[0].0,
            given: hash(wrong.0, &wrong.1),
        })
    );
}

#[test]
fn returns_the_same_error_after_an_error_and_done_after_done() {
    let blobs = blob_chain(2);
    let pack = thin_pack(&blobs, &[1]);
    let mut failed = Reader::new(pack.clone(), NO_LIMITS).unwrap();

    failed.next().unwrap();
    failed.no_base();

    let error = Err(ReadError::MissingBase(blobs[0].0));

    assert_eq!(failed.next(), error);
    assert_eq!(failed.next(), error);

    let mut done = Reader::new(Vec::new(), NO_LIMITS).unwrap();

    assert_eq!(done.next(), Ok(Step::Done(0)));
    assert_eq!(done.next(), Ok(Step::Done(0)));
}

#[test]
fn refuses_an_answer_when_no_base_was_asked_for() {
    for answer in [
        |r: &mut Reader| r.give_base(ObjectType::Blob, b"x".to_vec()),
        |r: &mut Reader| r.no_base(),
    ] {
        let mut reader = Reader::new(Vec::new(), NO_LIMITS).unwrap();

        answer(&mut reader);
        assert_eq!(reader.next(), Err(ReadError::UnaskedBase));
    }
}

#[test]
fn hands_on_each_object_with_how_it_arrived_and_a_delta_that_makes_its_base_with_nothing() {
    // `printf x | git hash-object --stdin`, and the same of "xy".
    let x = ObjectId::from_hex(b"c1b0730e0133447badcfd47fd144e254807b06e1").unwrap();
    let xy = ObjectId::from_hex(b"a08fd8b55a60a839ea1f498332a5db899a07dc99").unwrap();
    let blob_z = deflate(b"x").unwrap();
    let to_xy = append_delta(1, b"y");
    // A copy of the base's one byte: the result is the base again.
    let to_x = [1, 1, 0x90, 1];
    let (to_xy_z, to_x_z) = (deflate(&to_xy).unwrap(), deflate(&to_x).unwrap());
    let delta = |id, delta: &[u8], z| Entry::Delta {
        id,
        base: x,
        size: delta.len(),
        z,
    };
    let blob = Entry::Whole {
        id: x,
        kind: ObjectType::Blob,
        size: 1,
        z: &blob_z,
    };
    let pack = write_pack(
        &[blob, delta(xy, &to_xy, &to_xy_z), delta(x, &to_x, &to_x_z)],
        true,
    );
    let mut reader = Reader::new(pack, NO_LIMITS).unwrap();
    let steps: Vec<_> = (0..4).map(|_| reader.next().unwrap()).collect();
    // Where each stream is: after the 12-byte header, the blob's 1-byte entry header; after
    // the blob's stream, each delta's 1-byte header and its 1-byte distance back.
    let blob_at = 13..13 + blob_z.len();
    let to_xy_at = blob_at.end + 2..blob_at.end + 2 + to_xy_z.len();
    let object = |id, data: &[u8], encoding| {
        Step::Object(Object {
            id,
            kind: ObjectType::Blob,
            data: data.to_vec(),
            encoding,
        })
    };

    assert_eq!(
        steps,
        [
            object(x, b"x", Some(Encoding::Whole(blob_at.clone()))),
            object(
                xy,
                b"xy",
                Some(Encoding::Delta(Delta {
                    base: x,
                    size: to_xy.len(),
                    z: to_xy_at.clone(),
                })),
            ),
            object(x, b"x", None),
            Step::Done(3),
        ]
    );
    // The ranges are of the pack's own bytes: the streams as they were written.
    assert_eq!(reader.pack()[blob_at], blob_z);
    assert_eq!(reader.pack()[to_xy_at], to_xy_z);
}

/// A pack of the blob "x" and `deltas` ofs-deltas on it, each claiming a result of 2^55
/// bytes.
#[cfg(target_pointer_width = "64")]
fn deltas_claiming_2_to_the_55(deltas: usize) -> Vec<u8> {
    let blob = deflate(b"x").unwrap();
    let delta = [&[1][..], &varint(1 << 55), &[1, b'y']].concat();
    let delta_z = deflate(&delta).unwrap();
    let id = hash(ObjectType::Blob, b"x");
    let mut entries = vec![Entry::Whole {
        id,
        kind: ObjectType::Blob,
        size: 1,
        z: &blob,
    }];

    entries.extend((0..deltas).map(|_| Entry::Delta {
        id: ObjectId::ZERO,
        base: id,
        size: delta.len(),
        z: &delta_z,
    }));

    write_pack(&entries, true)
}

// On 32 bits no `usize` holds 2^55, so each claim is refused as over the per-file limit
// before the count or an allocation is reached.
#[cfg(target_pointer_width = "64")]
#[test]
fn reads_a_hostile_pack_under_every_limit_at_its_most_to_an_error_not_a_panic() {
    // 600 claims of 2^55 come to more than a u64 holds: the count is checked, not wrapped.
    assert_eq!(
        Reader::new(deltas_claiming_2_to_the_55(600), NO_LIMITS).err(),
        Some(ReadError::TotalTooLarge { max: u64::MAX })
    );

    // Three pass the first pass; then no allocator holds what the first one makes. That is the
    // host's memory, not a malformed pack: the error is the reader's own, not a delta's.
    assert_eq!(
        read(&deltas_claiming_2_to_the_55(3)).err(),
        Some(ReadError::OutOfMemory { size: 1 << 55 })
    );
}

#[test]
fn accepts_a_pack_exactly_at_each_limit_and_refuses_it_one_over() {
    let blobs = blob_chain(2);
    let (blob, delta) = (deflate(b"x").unwrap(), append_delta(1, b"y"));
    let delta_z = deflate(&delta).unwrap();
    let pack = write_pack(
        &[
            Entry::Whole {
                id: blobs[0].0,
                kind: ObjectType::Blob,
                size: 1,
                z: &blob,
            },
            Entry::Delta {
                id: blobs[1].0,
                base: blobs[0].0,
                size: delta.len(),
                z: &delta_z,
            },
        ],
        true,
    );
    // What the read costs: the blob's 1 byte; the delta's 7 (base size 1, result size 2, a copy
    // of 3 bytes, an insert of 1 and its "y"); and the 2 bytes the delta makes.
    assert_eq!(delta.len(), 7);
    let at = Limits {
        max_objects: 2,
        max_object_bytes: delta.len(),
        max_total_bytes: 1 + 7 + 2,
        max_base_bytes: 1,
    };
    let over = [
        Limits {
            max_objects: 1,
            ..at
        },
        Limits {
            max_object_bytes: delta.len() - 1,
            ..at
        },
        Limits {
            max_total_bytes: at.max_total_bytes - 1,
            ..at
        },
        Limits {
            max_base_bytes: 0,
            ..at
        },
    ];

    assert!(read_all(&pack, &BTreeMap::new(), at).is_ok());

    for limits in over {
        let error = read_all(&pack, &BTreeMap::new(), limits).err();

        assert!(
            error.as_ref().is_some_and(ReadError::is_limit),
            "{limits:?}: {error:?}"
        );
    }
}
