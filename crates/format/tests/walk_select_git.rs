//! `walk::Select` and `walk::Plan` over repositories real git made, judged by git. For wants W
//! and common commits H, `git rev-list --objects W --not H` is all the selection may leave
//! out of `git rev-list --objects W` (git's walk stops where it meets H; the selection may
//! stop sooner, which sends more), and what it finds the client has is in `git rev-list
//! --objects H`; with no H (a clone) it sends `rev-list --objects W` exactly. include-tag
//! sends, for a clone, what `git pack-objects --include-tag` packs. And a pack written as a plan
//! says, from deltas git made, is one `git index-pack --strict` takes, whole or thin, whose
//! chains `git verify-pack` finds 50 links long at most. The histories: merges, criss-cross
//! merges, tags, tags of tags, a tag of a tree and one of a blob, a gitlink, subtrees shared
//! between trees and commits, and commit times that lie.
//!
//! What git cannot judge: where between the two the selection falls (the commit-time cutoff is
//! grove's, and git's negotiation is not this), and the order, which is select.ts's.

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

use common::select::Store;
use common::{
    Git, NO_LIMITS, append_delta, blob_chain, history_with_deltas, read, read_all, write_pack,
};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::pack::Entry as PackEntry;
use grove_format::walk::Entry;
use grove_format::zlib::deflate;
use std::collections::{BTreeMap, BTreeSet};

/// Adds everything and commits it, at `time` (seconds) as the committer's date.
fn commit_at(git: &Git, message: &str, time: u64) -> ObjectId {
    git.run(&["add", "-A"]);

    let date = format!("@{time} +0000");
    let out = git.output(
        b"",
        &["commit", "-q", "--allow-empty", "-m", message],
        &[("GIT_COMMITTER_DATE", &date)],
    );

    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    git.id("HEAD")
}

/// Merges `other` into the branch checked out, at `time`.
fn merge_at(git: &Git, other: &str, time: u64) -> ObjectId {
    let date = format!("@{time} +0000");
    let out = git.output(
        b"",
        &["merge", "-q", "--no-ff", "-m", "merge", other],
        &[("GIT_COMMITTER_DATE", &date)],
    );

    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    git.id("HEAD")
}

/// A history of every shape the selection must get right:
///
/// - `main`: one, two (`dir` and `copy` the same subtree), a merge of `side`, then a
///   criss-cross: `x` and `y` each merge the other's first commit, and `main` merges both;
///   then a commit with a gitlink, and one at a time older than its parents.
/// - `old`: a branch off `two` whose commits say they are from long ago; `w`, one commit off
///   `two`.
/// - tags: `v1` of `two`, `v2` of `v1`, `tree` of `two`'s tree, `blob` of a blob, `v3` of
///   `main`.
fn history() -> Git {
    let git = Git::new();

    git.write("a.txt", b"a\n");
    git.write("dir/s.txt", b"shared\n");
    commit_at(&git, "one", 1000);
    git.write("copy/s.txt", b"shared\n");
    git.write("b.txt", b"b\n");
    commit_at(&git, "two", 2000);
    git.run(&["branch", "old"]);
    git.run(&["checkout", "-q", "-b", "side"]);
    git.write("side.txt", b"side\n");
    commit_at(&git, "side", 3000);
    git.run(&["checkout", "-q", "main"]);
    git.write("b.txt", b"b2\n");
    commit_at(&git, "three", 3100);
    merge_at(&git, "side", 3200);
    git.run(&["checkout", "-q", "-b", "x"]);
    git.write("x.txt", b"x\n");
    commit_at(&git, "x1", 4000);
    git.run(&["checkout", "-q", "-b", "y", "main"]);
    git.write("y.txt", b"y\n");
    commit_at(&git, "y1", 4100);
    git.run(&["branch", "y1"]);
    git.run(&["checkout", "-q", "x"]);
    git.run(&["branch", "x1"]);
    merge_at(&git, "y1", 4200);
    git.run(&["checkout", "-q", "y"]);
    merge_at(&git, "x1", 4300);
    git.run(&["checkout", "-q", "main"]);
    merge_at(&git, "x", 4400);
    merge_at(&git, "y", 4500);

    let other = git.id("x1");

    git.run(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{other},sub"),
    ]);
    git.run(&["commit", "-q", "-m", "gitlink"]);
    git.write("late.txt", b"late\n");
    commit_at(&git, "older than its parents", 10);
    git.run(&["checkout", "-q", "old"]);

    for i in 0..4 {
        git.write("old.txt", format!("old {i}\n").as_bytes());
        commit_at(&git, &format!("old {i}"), 5 + i);
    }

    git.run(&["checkout", "-q", "-b", "w", "main~6"]);
    git.write("w.txt", b"w\n");
    commit_at(&git, "w", 9000);
    git.run(&["checkout", "-q", "main"]);
    git.run(&["tag", "-a", "v1", "-m", "v1", "main~6"]);
    git.run(&["tag", "-a", "v2", "-m", "v2", "v1"]);
    git.run(&["tag", "-a", "tree", "-m", "tree", "main~6^{tree}"]);
    git.run(&["tag", "-a", "blob", "-m", "blob", "main:a.txt"]);
    git.run(&["tag", "-a", "v3", "-m", "v3", "main"]);

    git
}

/// A store of everything in `git`, with its tag refs in name order.
fn store_of(git: &Git) -> Store {
    let tags = git.run(&["for-each-ref", "--format=%(objectname)", "refs/tags/"]);

    Store {
        objects: git.objects(),
        tag_refs: tags
            .lines()
            .map(|l| ObjectId::from_hex(l.as_bytes()).unwrap())
            .collect(),
        ..Store::default()
    }
}

/// What `git rev-list --objects` lists of `revs`.
fn rev_list(git: &Git, revs: &[String]) -> BTreeSet<ObjectId> {
    let args = [
        &["rev-list", "--objects"][..],
        &revs.iter().map(String::as_str).collect::<Vec<_>>(),
    ]
    .concat();

    git.run(&args)
        .lines()
        .map(|l| ObjectId::from_hex(&l.as_bytes()[..40]).unwrap())
        .collect()
}

fn hexes(ids: &[ObjectId]) -> Vec<String> {
    ids.iter().map(|id| id.to_hex()).collect()
}

fn ids(git: &Git, revs: &[&str]) -> Vec<ObjectId> {
    revs.iter().map(|r| git.id(r)).collect()
}

#[test]
fn a_selection_sends_what_git_would_and_at_most_what_the_wants_reach() {
    let git = history();
    let store = store_of(&git);
    let cases: &[(&[&str], &[&str])] = &[
        (&["main"], &["main~1"]),
        (&["main"], &["side"]),
        (&["main"], &["x1", "y1"]),
        (&["x"], &["y"]),
        (&["y"], &["x"]),
        (&["main", "old"], &["main~7"]),
        (&["main"], &["old"]),
        (&["old"], &["main"]),
        (&["main"], &["old~3"]),
        (&["w"], &["old"]),
        (&["w", "main"], &["old", "x1"]),
        (&["v2", "tree", "blob"], &["main~7"]),
        (&["v3"], &["v1^{commit}"]),
        (&["main"], &["main"]),
        (&["main~7"], &["main"]),
    ];

    for (wants, haves) in cases {
        let w = ids(&git, wants);
        let h = ids(&git, haves);
        let s = store.select(&w, &h, false).unwrap();
        let sent: BTreeSet<ObjectId> = s.selected.iter().copied().collect();
        let all = rev_list(&git, &hexes(&w));
        let not: Vec<String> = h.iter().map(|h| format!("^{h}")).collect();
        let needed = rev_list(&git, &[hexes(&w), not].concat());
        let had = rev_list(&git, &hexes(&h));

        assert_eq!(
            sent.len(),
            s.selected.len(),
            "{wants:?} {haves:?}: one twice"
        );
        assert!(
            needed.is_subset(&sent),
            "{wants:?} {haves:?}: {:?}",
            needed.difference(&sent).collect::<Vec<_>>()
        );
        assert!(
            sent.is_subset(&all),
            "{wants:?} {haves:?}: {:?}",
            sent.difference(&all).collect::<Vec<_>>()
        );
        assert!(s.known.is_subset(&had), "{wants:?} {haves:?}");
    }
}

#[test]
fn commit_times_that_lie_send_more_than_git_and_never_less() {
    // `w` is one commit on `two`; the client has `old`, four commits on `two` that say they
    // are from 1970. The wants' walk ends at `one` before the client's reaches `two`, and its
    // commits are older than anything to be sent: it stops, and `two` and `one` go too.
    let git = history();
    let store = store_of(&git);
    let [w, old] = [git.id("w"), git.id("old")];
    let s = store.select(&[w], &[old], false).unwrap();
    let sent: BTreeSet<ObjectId> = s.selected.iter().copied().collect();
    let needed = rev_list(&git, &[w.to_hex(), format!("^{old}")]);
    let commits: BTreeSet<ObjectId> = ids(&git, &["w", "main~6", "main~7"]).into_iter().collect();

    assert!(needed.is_subset(&sent));
    assert!(sent.is_subset(&rev_list(&git, &[w.to_hex()])));
    assert_eq!(
        sent.iter()
            .copied()
            .filter(|id| store.objects[id].0 == ObjectType::Commit)
            .collect::<BTreeSet<_>>(),
        commits
    );
}

#[test]
fn a_clone_sends_exactly_what_the_wants_reach() {
    let git = history();
    let store = store_of(&git);

    for wants in [
        &["main"][..],
        &["old"],
        &["main", "old", "side"],
        &["v2"],
        &["tree"],
        &["blob"],
        &["x", "y"],
    ] {
        let w = ids(&git, wants);
        let s = store.select(&w, &[], false).unwrap();
        let sent: BTreeSet<ObjectId> = s.selected.iter().copied().collect();

        assert_eq!(sent.len(), s.selected.len(), "{wants:?}: one twice");
        assert_eq!(sent, rev_list(&git, &hexes(&w)), "{wants:?}");
        assert_eq!(s.known, BTreeSet::new(), "{wants:?}");
    }
}

#[test]
fn include_tag_in_a_clone_sends_what_git_pack_objects_include_tag_packs() {
    let git = history();
    let store = store_of(&git);

    for wants in [&["main"][..], &["main~6"], &["old"], &["side"], &["blob"]] {
        let w = ids(&git, wants);
        let s = store.select(&w, &[], true).unwrap();
        let sent: BTreeSet<ObjectId> = s.selected.iter().copied().collect();
        let revs = hexes(&w);
        let revs: Vec<&str> = revs.iter().map(String::as_str).collect();
        let pack = git.pack(&revs, &["--include-tag"]);
        let packed: BTreeSet<ObjectId> = read(&pack).unwrap().objects.into_keys().collect();

        assert_eq!(sent.len(), s.selected.len(), "{wants:?}: one twice");
        assert_eq!(sent, packed, "{wants:?}");
    }
}

/// The store of `git` with the deltas of a pack git made of `revs` with `flags`, each kept as
/// it came: its base, its size and its zlib stream, as a push stores them. A thin pack's bases
/// are read from `git`.
fn with_deltas(
    git: &Git,
    revs: &[&str],
    flags: &[&str],
) -> (Store, BTreeMap<ObjectId, (usize, Vec<u8>)>) {
    let mut store = store_of(git);
    let pack = git.pack(revs, flags);
    let mut deltas = BTreeMap::new();

    for (id, o) in read_all(&pack, &store.objects, NO_LIMITS).unwrap().objects {
        if let Some((base, size, z)) = o.delta() {
            store.bases.insert(id, base);
            deltas.insert(id, (size, z.to_vec()));
        }
    }

    (store, deltas)
}

/// The pack of `entries`, each delta as it was stored and each other object deflated whole.
fn pack_of(
    store: &Store,
    deltas: &BTreeMap<ObjectId, (usize, Vec<u8>)>,
    entries: &[Entry],
) -> Vec<u8> {
    let whole: Vec<(ObjectId, Vec<u8>)> = entries
        .iter()
        .filter(|e| e.base.is_none())
        .map(|e| (e.id, deflate(&store.objects[&e.id].1).unwrap()))
        .collect();
    let whole: BTreeMap<ObjectId, Vec<u8>> = whole.into_iter().collect();
    let entries: Vec<PackEntry<'_>> = entries
        .iter()
        .map(|e| match e.base {
            Some(base) => PackEntry::Delta {
                id: e.id,
                base,
                size: deltas[&e.id].0,
                z: &deltas[&e.id].1,
            },
            None => {
                let (kind, data) = &store.objects[&e.id];

                PackEntry::Whole {
                    id: e.id,
                    kind: *kind,
                    size: data.len(),
                    z: &whole[&e.id],
                }
            }
        })
        .collect();

    write_pack(&entries, true)
}

#[test]
fn a_planned_clone_is_a_pack_git_index_pack_strict_takes() {
    let git = history_with_deltas();
    let (store, deltas) = with_deltas(&git, &["main", "v1"], &[]);

    assert!(!deltas.is_empty());

    let main = git.id("main");
    let s = store.select(&[main], &[], true).unwrap();
    let plan = store.plan(s.select, false).unwrap();

    assert_eq!(plan.objects, plan.entries.len());
    assert_eq!(
        plan.deltas,
        plan.entries.iter().filter(|e| e.base.is_some()).count()
    );
    assert!(plan.deltas > 0);

    Git::verify_pack(&pack_of(&store, &deltas, &plan.entries), main);
}

#[test]
fn a_planned_thin_pack_is_one_git_index_pack_fix_thin_takes_beside_what_the_client_has() {
    let git = history_with_deltas();
    // As a push of main onto main~3 brings it: deltas on what the server had.
    let (store, deltas) = with_deltas(&git, &["main", "^main~3"], &["--thin"]);
    let [main, old] = [git.id("main"), git.id("main~3")];
    let s = store.select(&[main], &[old], false).unwrap();
    let plan = store.plan(s.select, true).unwrap();
    let sent: BTreeSet<ObjectId> = plan.entries.iter().map(|e| e.id).collect();
    let thin = plan
        .entries
        .iter()
        .filter(|e| e.base.is_some_and(|b| !sent.contains(&b)))
        .count();

    assert!(thin > 0, "no delta on what the client has");

    // The client: what main~3 reaches, then the thin pack.
    let client = Git::new();
    let client_has = git.pack(&[&old.to_hex()], &[]);

    client.bytes(&client_has, &["index-pack", "--strict", "--stdin"]);
    client.bytes(
        &pack_of(&store, &deltas, &plan.entries),
        &["index-pack", "--strict", "--fix-thin", "--stdin"],
    );
    client.run(&["update-ref", "refs/heads/main", &main.to_hex()]);
    client.run(&["fsck", "--strict", "--no-dangling"]);
}

#[test]
fn a_chain_of_120_deltas_is_planned_as_a_pack_whose_chains_git_finds_50_long_at_most() {
    let chain = blob_chain(121);
    let mut store = Store::default();
    let mut deltas = BTreeMap::new();
    let names: Vec<String> = (0..chain.len()).map(|i| format!("f{i:03}")).collect();

    for (i, (id, data)) in chain.iter().enumerate() {
        store.objects.insert(*id, (ObjectType::Blob, data.clone()));

        if i > 0 {
            let delta = append_delta(chain[i - 1].1.len(), b"y");

            store.bases.insert(*id, chain[i - 1].0);
            deltas.insert(*id, (delta.len(), deflate(&delta).unwrap()));
        }
    }

    let entries: Vec<(&str, &str, ObjectId)> = names
        .iter()
        .zip(&chain)
        .map(|(n, (id, _))| ("100644", n.as_str(), *id))
        .collect();
    let tree = store.tree(&entries);
    let commit = store.commit(tree, &[], 1);
    let s = store.select(&[commit], &[], false).unwrap();
    let plan = store.plan(s.select, false).unwrap();

    assert_eq!(plan.deltas, 120 - 2);

    let pack = pack_of(&store, &deltas, &plan.entries);
    let git = Git::new();

    std::fs::write(git.dir.join("p.pack"), &pack).unwrap();
    git.run(&["index-pack", "--strict", "p.pack"]);

    let verified = git.run(&["verify-pack", "-v", "p.idx"]);
    let longest = verified
        .lines()
        .filter_map(|l| l.strip_prefix("chain length = "))
        .map(|l| l.split(':').next().unwrap().parse::<usize>().unwrap())
        .max();

    assert_eq!(longest, Some(50));
}

#[test]
fn a_tree_naming_one_id_as_a_file_and_as_a_directory_is_refused_by_git_and_by_the_selection() {
    // R names T as `a` and `b`, a file and a directory in either order; T holds B. git's walk
    // refuses it ("has tree mode, but is not a tree", "has blob mode, but is not a blob"),
    // and so does the selection, rather than end without B.
    for (a, b) in [("100644", "40000"), ("40000", "100644")] {
        let git = Git::new();
        let blob = git.run_with(b"b\n", &["hash-object", "-w", "--stdin"]);
        let blob = ObjectId::from_hex(blob.as_bytes()).unwrap();
        let t = written(&git, "tree", &tree_of(&[("100644", "child", blob)]));
        let r = written(&git, "tree", &tree_of(&[(a, "a", t), (b, "b", t)]));
        let c = git.run_with(b"m\n", &["commit-tree", &r.to_hex()]);
        let c = ObjectId::from_hex(c.as_bytes()).unwrap();

        assert!(
            git.try_bytes(b"", &["rev-list", "--objects", &c.to_hex()])
                .is_err()
        );

        let store = store_of(&git);

        assert_eq!(
            store.select(&[c], &[], false).err(),
            Some(grove_format::walk::WalkError::FileAndTree { id: t }),
            "{a} {b}"
        );
    }
}

/// Writes `body` as an object of `kind` in `git`, whatever git would say of it.
fn written(git: &Git, kind: &str, body: &[u8]) -> ObjectId {
    let id = git.run_with(
        body,
        &["hash-object", "-w", "--literally", "-t", kind, "--stdin"],
    );

    ObjectId::from_hex(id.as_bytes()).unwrap()
}

/// A tree of `entries` in the order given.
fn tree_of(entries: &[(&str, &str, ObjectId)]) -> Vec<u8> {
    let mut body = Vec::new();

    for (mode, name, id) in entries {
        body.extend_from_slice(format!("{mode} {name}\0").as_bytes());
        body.extend_from_slice(&id.0);
    }

    body
}
