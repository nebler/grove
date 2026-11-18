//! Writing packs git accepts: whole objects, ofs-deltas, ref-deltas and thin packs, each checked
//! by `git index-pack --strict` and `git fsck --strict`.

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

use common::{Arrived, Git, NO_LIMITS, ReadAll, history_with_deltas, read_all, write_pack};
use grove_format::object::ObjectId;
use grove_format::pack::Entry;
use grove_format::zlib::deflate;
use std::collections::BTreeMap;

/// Each object's zlib stream as a store keeps it: the pack's own for a whole object, compressed
/// again for a delta's result.
fn streams(read: &ReadAll) -> BTreeMap<ObjectId, Vec<u8>> {
    read.objects
        .iter()
        .map(|(id, o)| {
            let z = match &o.arrived {
                Some(Arrived::Whole(z)) => z.clone(),
                Some(Arrived::Delta(..)) | None => deflate(&o.data).unwrap(),
            };

            (*id, z)
        })
        .collect()
}

/// Entries for every object read, each delta base before its deltas. With `deltas`, an object
/// that came as a delta is written as that delta. The entries borrow their streams from `read`
/// and `streams`.
fn bases_first<'a>(
    read: &'a ReadAll,
    streams: &'a BTreeMap<ObjectId, Vec<u8>>,
    deltas: bool,
) -> Vec<Entry<'a>> {
    // How many deltas deep in the pack an object is. A thin pack's base is on the other side,
    // not in the pack, so it ends a chain.
    let depth = |mut id: ObjectId| {
        let mut depth = 0;

        while let Some((base, _, _)) = read.objects[&id].delta().filter(|_| deltas) {
            if !read.objects.contains_key(&base) {
                break;
            }

            depth += 1;
            id = base;
        }

        depth
    };
    let mut ids: Vec<ObjectId> = read.order.clone();

    ids.sort_by_key(|&id| (depth(id), id));
    ids.into_iter()
        .map(|id| {
            let o = &read.objects[&id];

            match o.delta() {
                Some((base, size, z)) if deltas => Entry::Delta { id, base, size, z },
                Some(_) | None => Entry::Whole {
                    id,
                    kind: o.kind,
                    size: o.data.len(),
                    z: &streams[&id],
                },
            }
        })
        .collect()
}

/// A history, its tip, and what reading git's ofs-delta pack of it gave.
fn history() -> (Git, ObjectId, ReadAll) {
    let git = history_with_deltas();
    let tip = git.id("main");
    let read = read_all(
        &git.pack(&["main"], &["--delta-base-offset"]),
        &BTreeMap::new(),
        NO_LIMITS,
    );

    (git, tip, read.unwrap())
}

#[test]
fn writes_whole_objects_git_accepts_and_reads_them_back() {
    let (_git, tip, read) = history();
    let streams = streams(&read);
    let pack = write_pack(&bases_first(&read, &streams, false), true);

    Git::verify_pack(&pack, tip);
    assert_eq!(Git::deltas_in(&pack), 0);

    let back = read_all(&pack, &BTreeMap::new(), NO_LIMITS).unwrap();

    for (id, o) in &read.objects {
        assert_eq!(back.objects[id].data, o.data);
    }
}

#[test]
fn writes_the_deltas_a_push_brought_as_ofs_deltas() {
    let (_git, tip, read) = history();
    let streams = streams(&read);
    let deltas = read
        .objects
        .values()
        .filter(|o| o.delta().is_some())
        .count();
    let pack = write_pack(&bases_first(&read, &streams, true), true);

    Git::verify_pack(&pack, tip);
    assert_eq!(Git::deltas_in(&pack), deltas);
}

#[test]
fn writes_them_as_ref_deltas_when_the_client_takes_no_ofs_delta() {
    let (_git, tip, read) = history();
    let streams = streams(&read);
    let pack = write_pack(&bases_first(&read, &streams, true), false);
    let deltas = read
        .objects
        .values()
        .filter(|o| o.delta().is_some())
        .count();

    Git::verify_pack(&pack, tip);
    assert_eq!(Git::deltas_in(&pack), deltas);
}

#[test]
fn writes_a_thin_pack_git_completes_from_what_it_has() {
    let (git, tip, _) = history();
    let base = read_all(&git.pack(&["main~1"], &[]), &BTreeMap::new(), NO_LIMITS).unwrap();
    let thin = read_all(
        &git.pack(&["main", "^main~1"], &["--thin"]),
        &git.objects(),
        NO_LIMITS,
    );
    let thin = thin.unwrap();
    let (base_streams, thin_streams) = (streams(&base), streams(&thin));
    let other = Git::new();

    assert!(!thin.asked.is_empty());
    other.bytes(
        &write_pack(&bases_first(&base, &base_streams, false), true),
        &["index-pack", "--stdin"],
    );
    other.bytes(
        &write_pack(&bases_first(&thin, &thin_streams, true), true),
        &["index-pack", "--stdin", "--fix-thin"],
    );
    other.run(&["update-ref", "refs/heads/main", &tip.to_hex()]);
    other.run(&["fsck", "--full", "--strict", "--no-dangling"]);
}
