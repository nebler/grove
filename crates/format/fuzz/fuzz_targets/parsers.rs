//! Hands the fuzzer's bytes to every parser that is not the pack reader, with small limits: a
//! delta applied to a base, pkt-lines, a commit, a tag, a tree and a zlib stream. None may
//! panic. A tree that parses, and whose entries are in git's order, must re-encode to the bytes
//! it was parsed from.
//!
//! An input is two bytes, then the bytes every parser reads. The first byte says where the
//! delta's base ends and the delta starts, and where pkt-lines start; both bytes together are
//! the size the zlib stream must make.
//!
//! This file may panic: a panic here is the fuzzer's finding. The parsers may not.
#![no_main]

use grove_format::object::{
    Entry, TagHead, encode_tree, entries, parse_commit, parse_tag, parse_tree, tag_head,
};
use grove_format::pktline::{self, Bound};
use grove_format::{delta, zlib};
use libfuzzer_sys::fuzz_target;
use std::cmp::Ordering;

/// The most a delta or a zlib stream may make here.
const MOST: usize = 1 << 16;

fuzz_target!(|input: &[u8]| {
    let [a, b, data @ ..] = input else {
        return;
    };
    let split = usize::from(*a).min(data.len());
    let (base, delta) = data.split_at(split);

    if let Ok(made) = delta::apply(base, delta, MOST) {
        assert!(made.len() <= MOST);
    }

    let bound = Bound {
        lines: 64,
        bytes: MOST,
    };

    if let Ok(lines) = pktline::read(data, split, bound) {
        assert!(lines.lines.len() <= bound.lines);
        assert!(lines.end <= data.len().max(split));
    }

    let _ = parse_commit(data);
    let _ = parse_tag(data);

    for entry in entries(data) {
        if entry.is_err() {
            break;
        }
    }

    if let Ok(tree) = parse_tree(data)
        && tree.is_sorted_by(|x, y| git_order(x, y) != Ordering::Greater)
    {
        assert_eq!(encode_tree(&tree).unwrap(), data);
    }

    let size = usize::from(u16::from_le_bytes([*a, *b]));

    if let Ok(inflated) = zlib::inflate(data, size) {
        assert_eq!(inflated.data.len(), size);
        assert!(inflated.used <= data.len());
    }

    // The start of a stream names a target only if the whole stream does, and a whole stream
    // never asks for more.
    if let Ok(TagHead::Target(id)) = tag_head(data, true) {
        assert_eq!(tag_head(data, false), Ok(TagHead::Target(id)));
    }

    assert_ne!(tag_head(data, false), Ok(TagHead::More));
});

/// git's order of tree entries, as `base_name_compare` has it: by name, a directory's as if it
/// ended in "/". A directory is a mode whose octal value is 040000 in its type bits, however
/// many zeros the mode was written with.
///
/// This is a copy of the library's logic (`is_directory` and `tree_order` in `object.rs`), not
/// an independent oracle: it only picks which trees the check above applies to. The independent
/// judge of git's order is the test against `git fsck` in `tests/objects.rs`.
fn git_order(x: &Entry<'_>, y: &Entry<'_>) -> Ordering {
    let slash = |e: &Entry<'_>| {
        let mode = e
            .mode
            .iter()
            .fold(0u32, |mode, &d| (mode << 3) | u32::from(d - b'0'));

        if mode & 0o170000 == 0o040000 {
            &b"/"[..]
        } else {
            b""
        }
    };

    x.name
        .iter()
        .chain(slash(x))
        .cmp(y.name.iter().chain(slash(y)))
}
