//! Objects of a small history git made: their ids, trees, commits and tags, read and written
//! back as git does.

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

use common::Git;
use grove_format::object::{
    Entry, ObjectError, ObjectId, ObjectType, TagHead, encode_commit, encode_tree, hash,
    parse_commit, parse_tree, tag_head, tag_target,
};
use grove_format::zlib::{ZlibError, deflate};

/// Two branches merged, a nested tree, an executable, a symlink and an annotated tag.
fn small_history() -> Git {
    let git = Git::new();

    git.write("README", b"hello\n");
    git.write("src/a.rs", b"fn a() {}\n");
    git.write("src.txt", b"sorts before src/ in a tree\n");
    git.commit("first\n\nwith a body");
    git.run(&["checkout", "-q", "-b", "side"]);
    git.write("side.txt", b"side\n");
    git.commit("side");
    git.run(&["checkout", "-q", "main"]);
    git.write("run.sh", b"#!/bin/sh\n");
    // The executable and the symlink are made in git's index, not on disk, so that the tests
    // build for targets with no Unix file modes.
    git.run(&["add", "-A"]);
    git.run(&["update-index", "--chmod=+x", "run.sh"]);

    let readme = git.run_with(b"README", &["hash-object", "-w", "--stdin"]);

    git.run(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("120000,{readme},link"),
    ]);
    git.run(&["commit", "-q", "-m", "main"]);
    git.run(&["reset", "-q", "--hard"]);
    git.run(&["merge", "-q", "--no-ff", "-m", "merge", "side"]);
    git.run(&["tag", "-a", "v1", "-m", "a tag"]);

    git
}

#[test]
fn hashes_every_object_as_git_does() {
    let git = small_history();
    let objects = git.objects();

    assert!(objects.len() > 10);

    for (id, (kind, data)) in &objects {
        assert_eq!(hash(*kind, data), *id, "{} {id}", kind.name());
    }
}

#[test]
fn parses_and_re_encodes_every_tree_byte_for_byte_in_gits_order() {
    let git = small_history();
    let mut modes = Vec::new();

    for (kind, data) in git.objects().values() {
        if *kind == ObjectType::Tree {
            let mut entries = parse_tree(data).unwrap();

            modes.extend(entries.iter().map(|e| e.mode.to_vec()));
            // Whatever order they are given in, they are written in git's.
            entries.reverse();
            assert_eq!(encode_tree(&entries).unwrap(), *data);
        }
    }

    modes.sort();
    modes.dedup();
    assert_eq!(modes, [&b"100644"[..], b"100755", b"120000", b"40000"]);
}

#[test]
fn parses_and_re_encodes_commits_merges_included_byte_for_byte() {
    let git = small_history();
    let merge = git.id("main");

    for (id, (kind, data)) in &git.objects() {
        if *kind == ObjectType::Commit {
            let commit = parse_commit(data).unwrap();

            assert_eq!(encode_commit(&commit).unwrap(), *data);
            assert_eq!(commit.tree, git.id(&format!("{id}^{{tree}}")));

            if *id == merge {
                assert_eq!(commit.parents, [git.id("main^1"), git.id("main^2")]);
            }
        }
    }
}

#[test]
fn finds_an_annotated_tags_target() {
    let git = small_history();
    let tag = git.id("v1");
    let (_, data) = &git.objects()[&tag];

    assert_eq!(tag_target(data), Some(git.id("main")));
}

#[test]
fn finds_an_annotated_tags_target_in_the_start_of_its_stream_or_asks_for_more() {
    let git = small_history();
    let (_, data) = &git.objects()[&git.id("v1")];
    let z = deflate(data).unwrap();
    let target = TagHead::Target(git.id("main"));

    assert_eq!(tag_head(&z, false), Ok(target));

    let heads: Vec<_> = (0..=z.len()).map(|cut| tag_head(&z[..cut], true)).collect();
    let first = heads.iter().position(|h| *h == Ok(target)).unwrap();

    assert!(heads[..first].iter().all(|h| *h == Ok(TagHead::More)));
    assert!(heads[first..].iter().all(|h| *h == Ok(target)));
}

#[test]
fn asks_for_more_of_a_tag_whose_stream_spends_its_start_on_empty_blocks() {
    let git = small_history();
    let main = git.id("main");
    let z = deflate(format!("object {main}\ntype commit\ntag v1\n").as_bytes()).unwrap();
    // Empty stored blocks, each 5 bytes, leave the checksum and the output as they were.
    let padded = [&z[..2], &b"\0\0\0\xff\xff".repeat(52), &z[2..]].concat();

    assert_eq!(tag_head(&padded[..256], true), Ok(TagHead::More));
    assert_eq!(tag_head(&padded, false), Ok(TagHead::Target(main)));
}

#[test]
fn a_stored_tag_without_two_whole_lines_naming_an_object_and_a_type_has_no_target() {
    let git = small_history();
    let main = git.id("main").to_hex();
    let head = |data: &str, cut| tag_head(&deflate(data.as_bytes()).unwrap(), cut);

    assert_eq!(
        [
            head(&format!("object {main}\ntype commit\n"), false),
            head(&format!("object {main}\ntype commit"), false),
            head(&format!("object {main}\ntype commits\n"), false),
            head(&format!("type commit\nobject {main}\n"), false),
            head("", false),
            head(&format!("object {main}\ntype commit"), true),
        ],
        [
            Ok(TagHead::Target(git.id("main"))),
            Ok(TagHead::NoTarget),
            Ok(TagHead::NoTarget),
            Ok(TagHead::NoTarget),
            Ok(TagHead::NoTarget),
            Ok(TagHead::NoTarget),
        ]
    );

    let z = deflate(format!("object {main}\ntype commit\n").as_bytes()).unwrap();

    assert_eq!(tag_head(&z[..20], false), Err(ZlibError::Truncated));
    assert_eq!(tag_head(b"not zlib at all", true), Err(ZlibError::Corrupt));
}

#[test]
fn reads_uppercase_hex_in_a_commit_and_a_tag_as_git_does_and_writes_it_lowercase() {
    let git = small_history();
    let tree = git.id("main^{tree}");
    let commit = format!(
        "tree {}\nauthor a <a> 1 +0000\ncommitter c <c> 1 +0000\n\nupper\n",
        tree.to_hex().to_uppercase()
    );
    let write = |kind: &str, data: &str| {
        let out = git.run_with(
            data.as_bytes(),
            &["hash-object", "-t", kind, "-w", "--literally", "--stdin"],
        );

        ObjectId::from_hex(out.as_bytes()).unwrap()
    };
    let commit_id = write("commit", &commit);
    let tag = format!(
        "object {}\ntype commit\ntag up\ntagger t <t> 1 +0000\n\nupper\n",
        commit_id.to_hex().to_uppercase()
    );
    let tag_id = write("tag", &tag);

    // git reads both: it walks from the tag through the commit to the tree.
    let walked = git.run(&["rev-list", "--objects", &tag_id.to_hex()]);

    assert!(walked.contains(&tree.to_hex()), "{walked}");

    let parsed = parse_commit(commit.as_bytes()).unwrap();

    assert_eq!(parsed.tree, tree);
    assert_eq!(tag_target(tag.as_bytes()), Some(commit_id));
    // The id is kept as 20 bytes, so its case is not: written back, it is lowercase.
    assert_eq!(
        encode_commit(&parsed).unwrap(),
        commit
            .replace(&tree.to_hex().to_uppercase(), &tree.to_hex())
            .as_bytes()
    );
}

#[test]
fn refuses_the_trees_gits_own_walker_refuses_and_reads_the_rest() {
    let git = Git::new();
    let blob = git.run_with(b"hi", &["hash-object", "-w", "--stdin"]);
    let id = ObjectId::from_hex(blob.as_bytes()).unwrap();
    // One entry each: its mode and name, and what git's walker and this module make of it.
    let cases: [(&str, Result<(), ObjectError>); 7] = [
        ("abc a", Err(ObjectError::BadMode { offset: 0 })),
        (" a", Err(ObjectError::BadMode { offset: 0 })),
        ("100648 a", Err(ObjectError::BadMode { offset: 0 })),
        ("100644 ", Err(ObjectError::EmptyName { offset: 0 })),
        // fsck warns of these; the walker reads them.
        ("0100644 a", Ok(())),
        ("040000 d", Ok(())),
        ("100644 a/b", Ok(())),
    ];

    for (entry, want) in cases {
        let tree = [entry.as_bytes(), b"\0", &id.0].concat();
        let written = git.run_with(
            &tree,
            &["hash-object", "-t", "tree", "--literally", "-w", "--stdin"],
        );
        let listed = git.try_bytes(b"", &["ls-tree", &written]);

        assert_eq!(listed.is_ok(), want.is_ok(), "{entry:?}: {listed:?}");
        assert_eq!(parse_tree(&tree).map(|_| ()), want, "{entry:?}");
    }
}

/// What `git fsck` says of `tree`, written as it is.
fn fsck_says(git: &Git, tree: &[u8]) -> String {
    let id = git.run_with(
        tree,
        &["hash-object", "-t", "tree", "--literally", "-w", "--stdin"],
    );
    let said = match git.try_bytes(b"", &["fsck", "--no-dangling"]) {
        Ok(out) => out,
        Err(stderr) => stderr.into_bytes(),
    };

    String::from_utf8_lossy(&said)
        .lines()
        .filter(|l| l.contains(&id))
        .collect::<Vec<_>>()
        .join("\n")
}

// Found by the fuzzer (the parsers target): a directory's mode written other than "40000" was
// sorted as a file's.
#[test]
fn sorts_a_directory_by_its_modes_type_bits_as_git_does_however_the_mode_is_written() {
    let git = Git::new();
    let blob = git.run_with(b"hi", &["hash-object", "-w", "--stdin"]);
    let empty = git.run_with(b"", &["hash-object", "-t", "tree", "-w", "--stdin"]);
    let [blob, empty] = [blob, empty].map(|hex| ObjectId::from_hex(hex.as_bytes()).unwrap());
    // git counts a mode a directory by its type bits, 040000, so "a" sorts as "a/", after
    // "a.txt". The second tree is the one the fuzzer found, its modes 40644 and 10064440644.
    let entry = |mode: &'static [u8], name: &'static [u8], id| Entry { mode, name, id };
    let cases = [
        [
            entry(b"100644", b"a.txt", blob),
            entry(b"040000", b"a", empty),
        ],
        [
            entry(b"10064440644", b"a$", blob),
            entry(b"40644", b"a", empty),
        ],
    ];

    for entries in cases {
        let in_gits_order: Vec<u8> = entries
            .iter()
            .flat_map(|e| [e.mode, b" ", e.name, b"\0", &e.id.0].concat())
            .collect();

        assert!(
            !fsck_says(&git, &in_gits_order).contains("treeNotSorted"),
            "{entries:?}"
        );
        assert_eq!(
            encode_tree(&[entries[1], entries[0]]).unwrap(),
            in_gits_order
        );
        assert_eq!(parse_tree(&in_gits_order).unwrap(), entries);
    }
}

#[test]
fn the_empty_blob_hashes_to_the_id_git_hash_object_gives_it() {
    let empty = grove_format::object::hash(grove_format::object::ObjectType::Blob, b"");

    assert_eq!(empty.to_hex(), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
}
