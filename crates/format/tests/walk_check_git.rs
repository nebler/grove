//! `walk::Check` over repositories real git made, some with objects taken away or written
//! broken, judged by git: a root is whole exactly when `git rev-list --objects --missing=print`
//! from it finds every object and fails on none, and `git fsck --strict` of a repository
//! holding just those objects finds nothing wrong (its contents, its `.gitmodules` and
//! `.gitattributes`, and every link from the root). Every object is new, as a push brings it:
//! where the walk stops at an object out of quarantine is grove's own, which git cannot judge.
//! The walks the tests build by hand, which need no git, are in `walk_check.rs`.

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
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Check, CheckStep, Found, Limits, Read, SpecialFound};
use std::collections::BTreeMap;

type Objects = BTreeMap<ObjectId, (ObjectType, Vec<u8>)>;

/// The crate's verdict on `root`, every object of `objects` the push's own, in quarantine: the
/// refusal's text, or `None` for whole.
fn check(objects: &Objects, root: ObjectId, must_be: Option<ObjectType>) -> Option<String> {
    let mut check = Check::new(Limits {
        max_bytes: usize::MAX,
    });

    check.root(root, must_be).unwrap();

    loop {
        let ids = match check.step(400).unwrap() {
            CheckStep::Look(ids) => ids.to_vec(),
            CheckStep::Wait => panic!("a wait with every id answered"),
            CheckStep::Special(files) => {
                let files = files.to_vec();

                for f in files {
                    let body = &objects[&f.id].1;

                    check
                        .special(f.id, f.kind, SpecialFound::Body(body))
                        .unwrap();
                }

                continue;
            }
            CheckStep::Settled(verdict) => return verdict.err().map(|r| r.to_string()),
        };

        for id in ids {
            let found = match objects.get(&id) {
                None => Found::Missing,
                Some((ObjectType::Blob, _)) => Found::Unread(ObjectType::Blob),
                Some((ObjectType::Commit, body)) => Found::Body(Read::Commit, body),
                Some((ObjectType::Tree, body)) => Found::Body(Read::Tree, body),
                Some((ObjectType::Tag, body)) => Found::Body(Read::Tag, body),
            };

            check.answer(id, found).unwrap();
        }
    }
}

/// git's verdict on `root` in `git`: whether everything it reaches is there, of the types its
/// names say, and passes `git fsck --strict`.
fn judged(git: &Git, root: ObjectId) -> bool {
    let root = root.to_string();
    let Ok(listed) = git.try_bytes(b"", &["rev-list", "--objects", "--missing=print", &root])
    else {
        return false;
    };
    let listed = String::from_utf8(listed).unwrap();

    if listed.lines().any(|l| l.starts_with('?')) {
        return false;
    }

    // Just what the root reaches, so that fsck judges nothing else.
    let alone = Git::new();
    let objects = git.objects();

    for line in listed.lines() {
        let id = ObjectId::from_hex(line.split(' ').next().unwrap().as_bytes()).unwrap();
        let (kind, body) = &objects[&id];

        alone.run_with(
            body,
            &[
                "hash-object",
                "-w",
                "--literally",
                "-t",
                kind.name(),
                "--stdin",
            ],
        );
    }

    alone
        .try_bytes(b"", &["fsck", "--strict", "--no-dangling", &root])
        .is_ok()
}

/// Writes `body` as an object of `kind` in `git`, whatever git would say of it.
fn literally(git: &Git, kind: &str, body: &[u8]) -> ObjectId {
    ObjectId::from_hex(
        git.run_with(
            body,
            &["hash-object", "-w", "--literally", "-t", kind, "--stdin"],
        )
        .as_bytes(),
    )
    .unwrap()
}

/// A tree of `entries` as given, in that order.
fn raw_tree(entries: &[(&str, &str, ObjectId)]) -> Vec<u8> {
    let mut body = Vec::new();

    for (mode, name, id) in entries {
        body.extend_from_slice(format!("{mode} {name}\0").as_bytes());
        body.extend_from_slice(&id.0);
    }

    body
}

/// A commit of `tree` and `parents`.
fn commit_of(tree: ObjectId, parents: &[ObjectId]) -> Vec<u8> {
    let parents: String = parents.iter().map(|p| format!("parent {p}\n")).collect();

    format!("tree {tree}\n{parents}author t <t@t> 1700000000 +0000\ncommitter t <t@t> 1700000000 +0000\n\nm\n")
        .into_bytes()
}

/// A history git made: two commits of files in directories, a `.gitmodules` and a submodule's
/// entry, and an annotated tag.
fn history() -> Git {
    let git = Git::new();

    git.write("a.txt", b"a\n");
    git.write("src/b.txt", b"b\n");
    git.write("src/deep/c.txt", b"c\n");
    git.write(
        ".gitmodules",
        b"[submodule \"lib\"]\n\tpath = lib\n\turl = https://example.com/lib\n",
    );
    git.write(".gitattributes", b"*.c text\n");
    git.run(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{},lib", "5".repeat(40)),
    ]);
    git.commit("first");
    git.write("src/b.txt", b"b again\n");
    git.write("d.txt", b"d\n");
    git.commit("second");
    git.run(&["tag", "-a", "v1", "-m", "a tag"]);

    git
}

#[test]
fn a_history_git_made_is_whole_from_its_branch_its_tag_and_its_tree_as_git_finds_it() {
    let git = history();
    let objects = git.objects();
    let roots = [
        (git.id("main"), Some(ObjectType::Commit)),
        (git.id("v1"), None),
        (git.id("main^{tree}"), None),
        (git.id("main~1"), Some(ObjectType::Commit)),
    ];
    let verdicts: Vec<(Option<String>, bool)> = roots
        .iter()
        .map(|&(root, must_be)| (check(&objects, root, must_be), judged(&git, root)))
        .collect();

    assert_eq!(verdicts, vec![(None, true); 4]);
}

#[test]
fn any_one_object_taken_away_refuses_the_branch_as_git_does_and_names_it() {
    let git = history();
    let tip = git.id("main");
    let reached = git.run(&["rev-list", "--objects", "main"]);
    let mut verdicts = Vec::new();
    let mut expected = Vec::new();

    for line in reached.lines().skip(1) {
        let id = ObjectId::from_hex(line.split(' ').next().unwrap().as_bytes()).unwrap();
        let kind = git.objects()[&id].0;
        let without = git.copy();
        let hex = id.to_string();
        let (dir, file) = hex.split_at(2);

        std::fs::remove_file(without.dir.join(format!(".git/objects/{dir}/{file}"))).unwrap();
        verdicts.push((
            check(&without.objects(), tip, Some(ObjectType::Commit)),
            judged(&without, tip),
        ));
        expected.push((Some(format!("missing {} {id}", kind.name())), false));
    }

    assert!(expected.len() >= 10, "{}", expected.len());
    assert_eq!(verdicts, expected);
}

#[test]
fn an_object_git_refuses_at_any_depth_refuses_the_branch_as_git_does() {
    let git = history();
    let blob = git.id("main:a.txt");
    let tree = git.id("main^{tree}");
    let first = git.id("main~1");
    let bad_trees = [
        raw_tree(&[("100644", "b", blob), ("100644", "a", blob)]),
        raw_tree(&[("100645", "a", blob)]),
        raw_tree(&[("100644", ".git", blob)]),
        raw_tree(&[("120000", ".gitmodules", blob)]),
        raw_tree(&[("100644", "a", ObjectId::ZERO)]),
    ];
    let mut verdicts = Vec::new();

    for body in &bad_trees {
        let bad = literally(&git, "tree", body);

        // The broken tree as the root's tree, as a directory one and two below it, and as the
        // tree of a parent.
        let wrapped = literally(&git, "tree", &raw_tree(&[("40000", "d", bad)]));
        let twice = literally(&git, "tree", &raw_tree(&[("40000", "e", wrapped)]));

        for top in [bad, wrapped, twice] {
            let c = literally(&git, "commit", &commit_of(top, &[first]));

            verdicts.push((c, Some(ObjectType::Commit)));
        }

        let below = literally(&git, "commit", &commit_of(bad, &[]));

        verdicts.push((
            literally(&git, "commit", &commit_of(tree, &[below])),
            Some(ObjectType::Commit),
        ));
    }

    let no_author = format!("tree {tree}\ncommitter t <t@t> 1 +0000\n\nm\n");
    let bad_tag = format!("object {first}\ntype commit\n\nm\n");

    verdicts.push((
        literally(&git, "commit", no_author.as_bytes()),
        Some(ObjectType::Commit),
    ));
    verdicts.push((literally(&git, "tag", bad_tag.as_bytes()), None));

    let objects = git.objects();
    let seen: Vec<(bool, bool)> = verdicts
        .iter()
        .map(|&(root, must_be)| (check(&objects, root, must_be).is_none(), judged(&git, root)))
        .collect();

    // Refused by both, but a mode git does not write: git only notes 100645 (`badFilemode` is
    // of its lowest level) and reads it as 100644, where the crate's object check refuses it,
    // as the TypeScript's does (`fsck.rs` lists it among the corners stricter than git).
    let mut expected = vec![(false, false); 22];

    expected[4..8].fill((false, true));
    assert_eq!(seen, expected);
}

#[test]
fn a_name_of_another_type_than_its_object_refuses_the_root_as_git_does() {
    let git = history();
    let blob = git.id("main:a.txt");
    let tree = git.id("main^{tree}");
    let first = git.id("main~1");
    let roots = [
        // A commit whose tree is a blob, whose parent is a tree.
        literally(&git, "commit", &commit_of(blob, &[])),
        literally(&git, "commit", &commit_of(tree, &[tree])),
        // A directory that is a blob, a file that is a tree, a commit's tree a commit.
        literally(
            &git,
            "commit",
            &commit_of(
                literally(&git, "tree", &raw_tree(&[("40000", "d", blob)])),
                &[],
            ),
        ),
        literally(
            &git,
            "commit",
            &commit_of(
                literally(&git, "tree", &raw_tree(&[("100644", "f", tree)])),
                &[],
            ),
        ),
        literally(&git, "commit", &commit_of(first, &[])),
    ];
    let tags = [
        literally(
            &git,
            "tag",
            format!("object {tree}\ntype commit\ntag v\ntagger t <t@t> 1 +0000\n\nm\n").as_bytes(),
        ),
        literally(
            &git,
            "tag",
            format!("object {first}\ntype tree\ntag v\ntagger t <t@t> 1 +0000\n\nm\n").as_bytes(),
        ),
    ];
    let objects = git.objects();
    let mut seen: Vec<(bool, bool)> = roots
        .iter()
        .map(|&r| {
            (
                check(&objects, r, Some(ObjectType::Commit)).is_none(),
                judged(&git, r),
            )
        })
        .collect();

    seen.extend(
        tags.iter()
            .map(|&r| (check(&objects, r, None).is_none(), judged(&git, r))),
    );
    assert_eq!(seen, vec![(false, false); 7]);
}

#[test]
fn a_special_file_git_refuses_refuses_the_branch_as_git_does_and_one_it_takes_does_not() {
    let cases: [(&str, &[u8], bool); 6] = [
        (
            ".gitmodules",
            b"[submodule \"x\"]\n\tpath = x\n\turl = https://h/x\n",
            true,
        ),
        (
            ".gitmodules",
            b"[submodule \"x\"]\n\tpath = x\n\turl = -x\n",
            false,
        ),
        (".gitmodules", b"[submodule \"..\"]\n\tpath = x\n", false),
        (".gitmodules", b"[submodule \"x\"]\n\tpath = -x\n", false),
        (".gitattributes", b"*.c text\n", true),
        (".gitattributes", &[b'a'; 3000], false),
    ];
    let mut seen = Vec::new();
    let mut expected = Vec::new();

    for (name, content, whole) in cases {
        let git = Git::new();

        git.write(name, content);
        git.write("dir/x", b"x\n");

        let tip = git.commit("special");

        seen.push((
            check(&git.objects(), tip, Some(ObjectType::Commit)).is_none(),
            judged(&git, tip),
        ));
        expected.push((whole, whole));
    }

    assert_eq!(seen, expected);
}
