//! `walk::Reach` given objects and answers made by hand: what each type of body names in each
//! scope, bodies that cannot be read, answers the walk did not ask for or cannot go on from,
//! refs handed in late, a spent budget, a limit, a walk broken by an error, and the asks a
//! fetch's driver makes. It also covers garbage collection over hand-built graphs. The
//! fixtures need no git, so they run on 32 bits too. The walks over repositories git made are in
//! `walk_reach.rs`.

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

use grove_format::CodedError;
use grove_format::object::{Entry, ObjectError, ObjectId, ObjectType, encode_tree};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, Seen, Verdict, WalkError};

const NO_LIMIT: Limits = Limits {
    max_bytes: usize::MAX,
};

const A: ObjectId = ObjectId([0xa0; 20]);
const B: ObjectId = ObjectId([0xb0; 20]);
const C: ObjectId = ObjectId([0xc0; 20]);
const D: ObjectId = ObjectId([0xd0; 20]);
const E: ObjectId = ObjectId([0xe0; 20]);
const T: ObjectId = ObjectId([0x70; 20]);
const X: ObjectId = ObjectId([0x80; 20]);

fn commit(tree: ObjectId, parents: &[ObjectId]) -> Vec<u8> {
    let mut text = format!("tree {tree}\n");

    for p in parents {
        text += &format!("parent {p}\n");
    }

    (text + "author a <a> 1 +0000\ncommitter a <a> 1 +0000\n\nm\n").into_bytes()
}

fn tag(object: ObjectId, kind: &str) -> Vec<u8> {
    format!("object {object}\ntype {kind}\ntag v\ntagger a <a> 1 +0000\n\nm\n").into_bytes()
}

fn tree(entries: &[(&str, &str, ObjectId)]) -> Vec<u8> {
    let entries: Vec<Entry<'_>> = entries
        .iter()
        .map(|&(mode, name, id)| Entry {
            mode: mode.as_bytes(),
            name: name.as_bytes(),
            id,
        })
        .collect();

    encode_tree(&entries).unwrap()
}

/// A walk in `scope` for `targets` from the one ref `tip`.
fn walk(scope: Scope, targets: &[ObjectId], tip: ObjectId) -> Reach {
    let mut reach = Reach::new(targets, scope, NO_LIMIT).unwrap();

    reach.tips(&[tip]).unwrap();
    reach
}

/// The ids the next step hands out; empty for a wait or the end.
fn look(reach: &mut Reach, max_ids: usize) -> Vec<ObjectId> {
    match reach.step(max_ids).unwrap() {
        Ask::Look(ids) => ids.to_vec(),
        Ask::Wait | Ask::Done => Vec::new(),
    }
}

/// Answers `out`, the ids handed out and not answered, then every id the walk hands out, as
/// missing, until it is done: what it reached is then what it had met.
fn finish(reach: &mut Reach, out: &[ObjectId]) {
    let mut out = out.to_vec();

    loop {
        for id in out.drain(..) {
            reach.answer(id, Found::Missing).unwrap();
        }

        match reach.step(400).unwrap() {
            Ask::Look(ids) => out.extend_from_slice(ids),
            Ask::Wait => panic!("a wait with every id answered"),
            Ask::Done => return,
        }
    }
}

/// Which of `ids` a finished walk reached.
fn reached(reach: &Reach, ids: &[ObjectId]) -> Vec<bool> {
    ids.iter().map(|id| reach.reached(id).unwrap()).collect()
}

fn step(reach: &mut Reach) -> Ask<'static> {
    match reach.step(400).unwrap() {
        Ask::Look(_) => panic!("a look, where a wait or the end was due"),
        Ask::Wait => Ask::Wait,
        Ask::Done => Ask::Done,
    }
}

#[test]
fn over_history_a_commit_names_its_parents_and_not_its_tree() {
    let mut reach = walk(Scope::History, &[E], A);
    let body = commit(T, &[B, C]);

    assert_eq!(look(&mut reach, 400), [A]);
    reach.answer(A, Found::Body(Read::Commit, &body)).unwrap();
    assert_eq!(look(&mut reach, 400), [B, C]);
    finish(&mut reach, &[B, C]);
    assert_eq!(reached(&reach, &[A, B, C, T]), [true, true, true, false]);
}

#[test]
fn over_history_a_parent_or_a_tags_object_in_uppercase_hex_is_followed_as_git_follows_it() {
    let upper = |body: Vec<u8>| String::from_utf8(body).unwrap().replace("b0b0", "B0B0");
    let commit_body = upper(commit(T, &[B]));
    let tag_body = upper(tag(B, "commit"));

    assert!(commit_body.contains("parent B0B0") && tag_body.contains("object B0B0"));

    for (read, body) in [(Read::Commit, commit_body), (Read::Tag, tag_body)] {
        let mut reach = walk(Scope::History, &[E], A);

        assert_eq!(look(&mut reach, 400), [A]);
        reach.answer(A, Found::Body(read, body.as_bytes())).unwrap();
        assert_eq!(look(&mut reach, 400), [B]);
        finish(&mut reach, &[B]);
        assert_eq!(reached(&reach, &[B]), [true], "{read:?}");
    }
}

#[test]
fn over_everything_a_commit_names_its_tree_then_its_parents() {
    let mut reach = walk(Scope::Everything, &[], A);
    let body = commit(T, &[B, C]);

    assert_eq!(look(&mut reach, 400), [A]);
    reach.answer(A, Found::Body(Read::Commit, &body)).unwrap();
    assert_eq!(look(&mut reach, 400), [T, B, C]);
}

#[test]
fn a_tree_names_its_directories_to_ask_for_and_every_other_entry_but_a_submodule_to_meet() {
    let mut reach = walk(Scope::Everything, &[], T);
    let odd = |n| ObjectId([n; 20]);
    // A directory as git writes it and one with a leading zero; a file, an executable and a
    // link; a submodule's commit; and modes of no type git writes (a socket's, none at all),
    // which a push refuses. The walk keeps those as files, including noncanonical submodule
    // modes, so garbage collection preserves conservatively named objects.
    let body = tree(&[
        ("40000", "d", A),
        ("040000", "e", B),
        ("100644", "f", C),
        ("100755", "g", D),
        ("120000", "h", E),
        ("140000", "o", odd(3)),
        ("160000", "s", odd(1)),
        ("160644", "t", odd(4)),
        ("0160000", "u", odd(5)),
        ("777", "x", odd(2)),
    ]);

    assert_eq!(look(&mut reach, 400), [T]);
    reach.answer(T, Found::Body(Read::Tree, &body)).unwrap();
    assert_eq!(look(&mut reach, 400), [A, B]);
    finish(&mut reach, &[A, B]);
    assert_eq!(
        reached(&reach, &[C, D, E, odd(3), odd(1), odd(4), odd(5), odd(2)]),
        [true, true, true, true, false, true, true, true]
    );
}

#[test]
fn a_tree_that_names_one_id_as_a_file_and_as_a_directory_asks_for_it_once() {
    let mut reach = walk(Scope::Everything, &[], T);
    let body = tree(&[("100644", "a", A), ("40000", "b", A), ("40000", "c", B)]);

    look(&mut reach, 400);
    reach.answer(T, Found::Body(Read::Tree, &body)).unwrap();
    // Asked for as the directory names it, and read as what the caller finds.
    assert_eq!(look(&mut reach, 400), [A, B]);

    let inner = tree(&[("100644", "f", C)]);

    reach.answer(A, Found::Body(Read::Tree, &inner)).unwrap();
    reach.answer(B, Found::Missing).unwrap();
    assert!(matches!(step(&mut reach), Ask::Done));
    assert_eq!(reached(&reach, &[A, B, C]), [true, true, true]);
}

#[test]
fn over_history_a_tree_names_nothing_and_a_tags_object_is_asked_for_whatever_its_type() {
    let mut history = walk(Scope::History, &[E], A);
    let blob_tag = tag(B, "blob");
    let body = tree(&[("40000", "d", C)]);

    look(&mut history, 400);
    history
        .answer(A, Found::Body(Read::Tag, &blob_tag))
        .unwrap();
    assert_eq!(look(&mut history, 400), [B]);

    let mut trees = walk(Scope::History, &[E], T);

    look(&mut trees, 400);
    trees.answer(T, Found::Body(Read::Tree, &body)).unwrap();
    assert!(matches!(trees.step(400).unwrap(), Ask::Done));
    assert_eq!(trees.reached(&C), Ok(false));
}

#[test]
fn over_everything_a_tags_object_is_asked_for_whatever_type_the_tag_says_and_read_as_found() {
    // The tag says blob; the object is a tree, whose file is reached through it.
    let mut reach = walk(Scope::Everything, &[], A);
    let lie = tag(B, "blob");
    let body = tree(&[("100644", "f", C)]);

    look(&mut reach, 400);
    reach.answer(A, Found::Body(Read::Tag, &lie)).unwrap();
    assert_eq!(look(&mut reach, 400), [B]);
    reach.answer(B, Found::Body(Read::Tree, &body)).unwrap();
    assert!(matches!(step(&mut reach), Ask::Done));
    assert_eq!(reached(&reach, &[B, C]), [true, true]);
}

#[test]
fn an_object_answered_without_its_body_names_nothing() {
    for (scope, found) in [
        (Scope::Everything, Found::Missing),
        (Scope::Everything, Found::Unread(ObjectType::Blob)),
        (Scope::History, Found::Missing),
        (Scope::History, Found::Whole(ObjectType::Commit)),
        (Scope::History, Found::Unread(ObjectType::Tree)),
    ] {
        let mut reach = walk(scope, &[E], A);

        look(&mut reach, 400);
        reach.answer(A, found).unwrap();
        assert!(matches!(reach.step(400).unwrap(), Ask::Done), "{found:?}");
        assert_eq!(reach.reached(&A), Ok(true));
    }
}

#[test]
fn over_everything_an_answer_that_would_stop_below_an_object_breaks_the_walk() {
    for found in [
        Found::Spent,
        Found::Whole(ObjectType::Tree),
        Found::Whole(ObjectType::Blob),
        Found::Unread(ObjectType::Commit),
        Found::Unread(ObjectType::Tree),
        Found::Unread(ObjectType::Tag),
    ] {
        let mut reach = walk(Scope::Everything, &[], A);

        look(&mut reach, 400);
        assert_eq!(
            reach.answer(A, found),
            Err(WalkError::Partial { id: A }),
            "{found:?}"
        );
        assert_eq!(reach.step(400), Err(WalkError::Broken), "{found:?}");
        assert_eq!(reach.reached(&A), Err(WalkError::Broken), "{found:?}");
    }

    assert_eq!(
        WalkError::Partial { id: A }.blame(),
        grove_format::Blame::Host
    );
}

#[test]
fn a_body_that_cannot_be_read_is_an_error_saying_which_object_and_where() {
    let cases: [(Scope, Read, &[u8], WalkError); 6] = [
        (
            Scope::History,
            Read::Commit,
            b"tree 1234\n\n",
            WalkError::BadCommit {
                id: A,
                error: ObjectError::BadCommit { offset: 0 },
            },
        ),
        // The error points to the parent line, even when the walk only reads history.
        (
            Scope::History,
            Read::Commit,
            format!("tree {T}\nparent x\n\n").leak().as_bytes(),
            WalkError::BadCommit {
                id: A,
                error: ObjectError::BadCommit { offset: 46 },
            },
        ),
        (
            Scope::Everything,
            Read::Commit,
            format!("tree {T}\nparent x\n\n").leak().as_bytes(),
            WalkError::BadCommit {
                id: A,
                error: ObjectError::BadCommit { offset: 46 },
            },
        ),
        // No tree line: over history no matter, over everything git's "bogus commit".
        (
            Scope::Everything,
            Read::Commit,
            b"author a <a> 1 +0000\n\n",
            WalkError::BadCommit {
                id: A,
                error: ObjectError::BadCommit { offset: 0 },
            },
        ),
        (
            Scope::Everything,
            Read::Tree,
            b"100644 a\0short",
            WalkError::BadTree {
                id: A,
                error: ObjectError::TruncatedTree { offset: 0 },
            },
        ),
        (
            Scope::History,
            Read::Tag,
            b"type commit\n\n",
            WalkError::BadTag { id: A },
        ),
    ];

    for (scope, read, body, want) in cases {
        let mut reach = walk(scope, &[E], A);

        look(&mut reach, 400);
        assert_eq!(reach.answer(A, Found::Body(read, body)), Err(want));
        assert_eq!(want.blame(), grove_format::Blame::Input);
    }

    let mut history = walk(Scope::History, &[E], A);

    look(&mut history, 400);
    history
        .answer(A, Found::Body(Read::Commit, b"author a <a> 1 +0000\n\n"))
        .unwrap();
}

#[test]
fn an_answer_the_walk_did_not_ask_for_is_the_hosts_error() {
    let body = commit(T, &[B, C]);
    let unasked = |id| Err(WalkError::Unasked { id });
    // A walk that has handed out A, been answered for it, and handed out B of B and C.
    let at_b = || {
        let mut reach = walk(Scope::History, &[E], A);

        look(&mut reach, 400);
        reach.answer(A, Found::Body(Read::Commit, &body)).unwrap();
        assert_eq!(look(&mut reach, 1), [B]);
        reach
    };

    // Before it is handed out.
    let mut fresh = walk(Scope::History, &[E], A);

    assert_eq!(fresh.answer(A, Found::Missing), unasked(A));

    // A second time, an id never met, and one of the level not handed out yet.
    for id in [A, D, C] {
        assert_eq!(at_b().answer(id, Found::Missing), unasked(id));
    }

    assert_eq!(
        WalkError::Unasked { id: A }.blame(),
        grove_format::Blame::Host
    );
}

#[test]
fn refs_handed_in_once_the_walk_started_are_refused() {
    let mut reach = walk(Scope::History, &[E], A);

    look(&mut reach, 400);
    assert_eq!(reach.tips(&[B]), Err(WalkError::LateTips));
}

#[test]
fn ids_are_handed_out_at_most_max_ids_at_a_time_and_at_least_one() {
    let mut reach = Reach::new(&[E], Scope::History, NO_LIMIT).unwrap();

    reach.tips(&[A, B, A, C]).unwrap();
    assert_eq!(look(&mut reach, 0), [A]);
    assert_eq!(look(&mut reach, 1), [B]);
    assert_eq!(look(&mut reach, 5), [C]);
    assert!(matches!(step(&mut reach), Ask::Wait));
}

#[test]
fn a_walk_waits_for_the_last_answer_of_a_level_before_the_next() {
    let mut reach = Reach::new(&[E], Scope::History, NO_LIMIT).unwrap();
    let a = commit(T, &[C]);

    reach.tips(&[A, B]).unwrap();
    assert_eq!(look(&mut reach, 400), [A, B]);
    reach.answer(A, Found::Body(Read::Commit, &a)).unwrap();
    assert!(matches!(step(&mut reach), Ask::Wait));
    reach.answer(B, Found::Missing).unwrap();
    assert_eq!(look(&mut reach, 400), [C]);
}

#[test]
fn over_history_tips_say_when_every_target_is_met_and_the_walk_then_has_nothing_to_do() {
    let mut reach = Reach::new(&[B, A, B], Scope::History, NO_LIMIT).unwrap();

    assert!(!reach.tips(&[C, A]).unwrap());
    assert!(reach.tips(&[B]).unwrap());
    assert!(matches!(step(&mut reach), Ask::Done));
    assert_eq!(reached(&reach, &[A, B, C, D]), [true, true, true, false]);

    // With no targets the walk needs no ref pages.
    let mut none = Reach::new(&[], Scope::History, NO_LIMIT).unwrap();

    assert!(none.tips(&[]).unwrap());
    assert!(matches!(step(&mut none), Ask::Done));
}

#[test]
fn over_everything_tips_never_say_the_refs_may_stop_whatever_the_targets() {
    for targets in [&[][..], &[A], &[A, B, C]] {
        let mut reach = Reach::new(targets, Scope::Everything, NO_LIMIT).unwrap();
        let said: Vec<bool> = [&[][..], &[A], &[B, A], &[C]]
            .iter()
            .map(|page| reach.tips(page).unwrap())
            .collect();

        assert_eq!(said, [false; 4], "{targets:?}");
        // And the walk goes on to every ref of every page.
        assert_eq!(look(&mut reach, 400), [A, B, C], "{targets:?}");
    }
}

#[test]
fn a_spent_budget_ends_the_walk_and_answers_still_out_are_taken() {
    let mut reach = Reach::new(&[E], Scope::History, NO_LIMIT).unwrap();
    let c = commit(T, &[D]);

    reach.tips(&[A, B, C]).unwrap();
    look(&mut reach, 400);
    reach.answer(A, Found::Spent).unwrap();
    reach.answer(C, Found::Body(Read::Commit, &c)).unwrap();
    assert_eq!(reach.reached(&D), Err(WalkError::Unfinished));
    assert!(matches!(step(&mut reach), Ask::Done));
    assert_eq!(reached(&reach, &[A, B, C, D]), [true, true, true, false]);
    reach.answer(B, Found::Missing).unwrap();
    assert_eq!(
        reach.answer(B, Found::Missing),
        Err(WalkError::Unasked { id: B })
    );
}

#[test]
fn a_walk_past_its_limit_is_refused_as_too_large() {
    let max_bytes = 4096;
    let limits = Limits { max_bytes };
    let many: Vec<ObjectId> = (0..1000u32).map(|n| nth(0, n)).collect();
    let too_large = WalkError::TooLarge { max: max_bytes };

    assert_eq!(
        Reach::new(&many, Scope::History, limits).err(),
        Some(too_large)
    );

    let mut reach = Reach::new(&[E], Scope::History, limits).unwrap();

    assert_eq!(reach.tips(&many), Err(too_large));
    assert!(too_large.is_limit());
}

#[test]
fn targets_refused_by_their_count_alone_are_those_a_walk_refuses() {
    // 20 bytes a target: 50 of them fit 1,000 bytes and 51 do not.
    let limits = Limits { max_bytes: 1000 };
    let verdicts: Vec<_> = [0usize, 1, 50, 51, 1000, usize::MAX]
        .iter()
        .map(|&count| {
            let by_count = Reach::check_targets(count, limits).err();
            let made = if count <= 1000 {
                let targets: Vec<ObjectId> = (0..count as u32).map(|n| nth(3, n)).collect();

                Reach::new(&targets, Scope::History, limits).err()
            } else {
                by_count
            };

            (count, by_count, made)
        })
        .collect();
    let too_large = Some(WalkError::TooLarge { max: 1000 });

    assert_eq!(
        verdicts,
        [
            (0, None, None),
            (1, None, None),
            (50, None, None),
            (51, too_large, too_large),
            (1000, too_large, too_large),
            (usize::MAX, too_large, too_large),
        ]
    );
}

#[test]
fn a_walk_holds_what_it_counts_within_its_limit() {
    let max_bytes = 20_000;
    let mut reach = Reach::new(&[E], Scope::Everything, Limits { max_bytes }).unwrap();
    let before = reach.bytes();
    let tips: Vec<ObjectId> = (0..100u32).map(|n| nth(1, n)).collect();

    reach.tips(&tips).unwrap();

    let after = reach.bytes();

    // 100 ids held (24 bytes each) and queued (20 bytes and a 4-byte number each), at least.
    assert!(
        after >= before + 100 * (24 + 20 + 4),
        "{before} then {after}"
    );
    assert!(after <= max_bytes, "{after}");

    // Past the limit it is refused, and what it holds is still within it.
    let more: Vec<ObjectId> = (0..1000u32).map(|n| nth(2, n)).collect();
    let mut again = Reach::new(&[E], Scope::Everything, Limits { max_bytes }).unwrap();

    assert_eq!(
        again.tips(&more),
        Err(WalkError::TooLarge { max: max_bytes })
    );
    assert!(again.bytes() <= max_bytes, "{}", again.bytes());
}

/// A tree of the directories A, B and C and 3,000 files.
fn wide_tree() -> Vec<u8> {
    let files: Vec<(String, ObjectId)> = (0..3000u32)
        .map(|n| (format!("f{n:04}"), nth(0x33, n)))
        .collect();
    let mut entries: Vec<(&str, &str, ObjectId)> =
        vec![("40000", "a", A), ("40000", "b", B), ("40000", "c", C)];

    entries.extend(
        files
            .iter()
            .map(|(name, id)| ("100644", name.as_str(), *id)),
    );
    tree(&entries)
}

#[test]
fn a_wide_tree_only_reserves_a_follow_slot_for_each_directory() {
    let mut reach = walk(Scope::Everything, &[], T);
    let body = wide_tree();

    assert_eq!(look(&mut reach, 400), [T]);
    reach.answer(T, Found::Body(Read::Tree, &body)).unwrap();
    // The unbounded walk held 438,176 bytes with a follow slot for each file.
    assert!(reach.bytes() < 400_000, "{}", reach.bytes());
    assert_eq!(look(&mut reach, 400), [A, B, C]);
}

#[test]
fn after_an_error_the_walk_is_broken_and_says_nothing_of_what_it_reached() {
    // The reviewer's case: the tree's names do not fit, and its 3 directories would be lost
    // if the walk then said it was done.
    let body = wide_tree();
    let mut reach = Reach::new(&[], Scope::Everything, Limits { max_bytes: 20_000 }).unwrap();

    reach.tips(&[T]).unwrap();
    look(&mut reach, 400);
    assert_eq!(
        reach.answer(T, Found::Body(Read::Tree, &body)),
        Err(WalkError::TooLarge { max: 20_000 })
    );
    assert_eq!(reach.step(400), Err(WalkError::Broken));
    assert_eq!(reach.answer(T, Found::Missing), Err(WalkError::Broken));
    assert_eq!(reach.tips(&[A]), Err(WalkError::Broken));
    assert_eq!(reach.reached(&T), Err(WalkError::Broken));
    assert_eq!(reach.check_unbroken(), Err(WalkError::Broken));
    assert_eq!(reach.check_finished(), Err(WalkError::Broken));
    assert_eq!(WalkError::Broken.blame(), grove_format::Blame::Host);

    // An error of the host's breaks it as well: an answer for an id not out.
    let mut unasked = walk(Scope::History, &[E], A);

    look(&mut unasked, 400);
    assert_eq!(
        unasked.answer(B, Found::Missing),
        Err(WalkError::Unasked { id: B })
    );
    assert_eq!(unasked.answer(A, Found::Missing), Err(WalkError::Broken));
    assert_eq!(unasked.step(400), Err(WalkError::Broken));

    // And refs handed in late.
    let mut late = walk(Scope::History, &[E], A);

    look(&mut late, 400);
    assert_eq!(late.tips(&[B]), Err(WalkError::LateTips));
    assert_eq!(late.answer(A, Found::Missing), Err(WalkError::Broken));
}

#[test]
fn a_walk_says_what_it_reached_only_once_it_is_done() {
    let mut reach = walk(Scope::Everything, &[], A);

    assert_eq!(reach.reached(&A), Err(WalkError::Unfinished));
    look(&mut reach, 400);
    assert_eq!(reach.reached(&A), Err(WalkError::Unfinished));
    assert_eq!(reach.check_finished(), Err(WalkError::Unfinished));
    // Asked too soon, it is not broken: it goes on.
    assert_eq!(reach.check_unbroken(), Ok(()));
    reach.answer(A, Found::Missing).unwrap();
    assert_eq!(reach.reached(&A), Err(WalkError::Unfinished));
    assert!(matches!(step(&mut reach), Ask::Done));
    assert_eq!(reach.check_finished(), Ok(()));
    assert_eq!(reached(&reach, &[A, B]), [true, false]);
    assert!(matches!(step(&mut reach), Ask::Done));
    assert_eq!(WalkError::Unfinished.blame(), grove_format::Blame::Host);
}

/// The `n`th id of a family `f`: distinct for every (f, n).
fn nth(f: u8, n: u32) -> ObjectId {
    let mut id = [f; 20];

    id[..4].copy_from_slice(&n.to_be_bytes());
    ObjectId(id)
}

/// Drives a walk over history from `R` (a commit whose parents are `P0` to `P899`, each `Pi`'s
/// one parent `Qi`) for the one target `Q5`, 400 ids a step, as a fetch's driver does: each
/// step's ids answered in order, a body charged to `budget` before it is answered, and once
/// one does not fit, `Spent` and nothing more charged or answered. Returns the asks, and the
/// walk once done.
fn fetch_walk(budget: usize) -> (Vec<Vec<ObjectId>>, Reach) {
    let r = nth(0x50, 9999);
    let ps: Vec<ObjectId> = (0..900).map(|n| nth(0x51, n)).collect();
    let body_of = |id: ObjectId| {
        if id == r {
            Some(commit(T, &ps))
        } else {
            ps.iter()
                .position(|p| *p == id)
                .map(|n| commit(T, &[nth(0x52, n as u32)]))
        }
    };
    let mut reach = Reach::new(&[nth(0x52, 5)], Scope::History, NO_LIMIT).unwrap();
    let mut left = budget;
    let mut asked = Vec::new();
    let mut spent = false;

    reach.tips(&[r]).unwrap();

    while let Ask::Look(ids) = reach.step(400).unwrap() {
        let ids = ids.to_vec();

        for &id in &ids {
            if spent {
                break;
            }

            match body_of(id) {
                None => reach.answer(id, Found::Missing).unwrap(),
                Some(body) if body.len() > left => {
                    spent = true;
                    reach.answer(id, Found::Spent).unwrap();
                }
                Some(body) => {
                    left -= body.len();
                    reach.answer(id, Found::Body(Read::Commit, &body)).unwrap();
                }
            }
        }

        asked.push(ids);
    }

    (asked, reach)
}

#[test]
fn over_history_the_level_in_which_the_last_target_is_met_is_handed_out_to_its_end_as_the_typescript_does()
 {
    let r = nth(0x50, 9999);
    let p = |range: std::ops::Range<u32>| range.map(|n| nth(0x51, n)).collect::<Vec<_>>();

    // `reached` in select.ts: the refs page holds R, so left = {Q5} and frontier = [R]. Level 1:
    // the one chunk [R] is charged and read; it names P0..P899, none a target. Level 2:
    // frontier = P0..P899, in chunks of READ_BATCH (400): [P0..P399] is read and P5 names Q5,
    // so left is empty, but the `for` over chunks goes on: [P400..P799], then [P800..P899],
    // each charged and read. Only then does the `while` look at `left.size` and stop: Q0..Q899
    // are never looked up.
    let (asked, reach) = fetch_walk(usize::MAX);

    assert_eq!(asked, [vec![r], p(0..400), p(400..800), p(800..900)]);
    assert_eq!(reach.reached(&nth(0x52, 5)), Ok(true));
    // Once Q5 is met the rest are taken and not read: the work is the ref, 901 answers, and
    // the names of R (900) and of P0 to P5 (one each).
    assert_eq!(reach.work(), 1 + 901 + 900 + 6);

    // With room for R and 500 of the P: the second chunk's charge fails at P500
    // (`findIndex` = 100), so `spent`, P400..P499 are read and the `for` breaks: the third
    // chunk is never looked up.
    let one = commit(T, &[nth(0x52, 0)]).len();
    let (asked, reach) = fetch_walk(commit(T, &p(0..900)).len() + 500 * one);

    assert_eq!(asked, [vec![r], p(0..400), p(400..800)]);
    assert_eq!(reach.reached(&nth(0x52, 5)), Ok(true));
}

/// Drives a walk over everything from `tips`, 400 ids a step, answering each step's ids in
/// the order handed out, or the reverse: an id in `bodies` with its body, any other missing.
/// Returns the asks, and the walk once done.
fn drive(
    tips: &[ObjectId],
    bodies: &[(ObjectId, Read, Vec<u8>)],
    reverse: bool,
) -> (Vec<Vec<ObjectId>>, Reach) {
    let mut reach = Reach::new(&[], Scope::Everything, NO_LIMIT).unwrap();
    let mut asked = Vec::new();

    reach.tips(tips).unwrap();

    while let Ask::Look(ids) = reach.step(400).unwrap() {
        let mut ids = ids.to_vec();

        asked.push(ids.clone());

        if reverse {
            ids.reverse();
        }

        for id in ids {
            match bodies.iter().find(|(b, ..)| *b == id) {
                Some((_, read, body)) => reach.answer(id, Found::Body(*read, body)).unwrap(),
                None => reach.answer(id, Found::Missing).unwrap(),
            }
        }
    }

    (asked, reach)
}

/// X, a directory of the one file C.
fn x_dir() -> (ObjectId, Read, Vec<u8>) {
    (X, Read::Tree, tree(&[("100644", "f", C)]))
}

#[test]
fn an_id_met_as_a_file_is_asked_for_when_another_tree_of_its_level_names_it_as_a_directory() {
    // T names X as a file, E as a directory: X is asked for whichever answer comes first.
    let bodies = [
        (T, Read::Tree, tree(&[("100644", "x", X)])),
        (E, Read::Tree, tree(&[("40000", "x", X)])),
        x_dir(),
    ];

    for reverse in [false, true] {
        let (asked, reach) = drive(&[T, E], &bodies, reverse);

        assert_eq!(asked, [vec![T, E], vec![X]], "{reverse}");
        assert_eq!(reached(&reach, &[X, C]), [true, true], "{reverse}");
    }
}

#[test]
fn an_id_met_as_a_file_is_asked_for_when_a_tree_of_a_later_level_names_it_as_a_directory() {
    // T names X as a file; E names B, a directory, which names X as one.
    let bodies = [
        (T, Read::Tree, tree(&[("100644", "x", X)])),
        (E, Read::Tree, tree(&[("40000", "b", B)])),
        (B, Read::Tree, tree(&[("40000", "x", X)])),
        x_dir(),
    ];
    let (asked, reach) = drive(&[T, E], &bodies, false);

    assert_eq!(asked, [vec![T, E], vec![B], vec![X]]);
    assert_eq!(reached(&reach, &[B, X, C]), [true, true, true]);

    // And the other way: asked for as a directory first, then named as a file a level
    // below, which changes nothing.
    let bodies = [
        (T, Read::Tree, tree(&[("40000", "x", X)])),
        (E, Read::Tree, tree(&[("40000", "b", B)])),
        (B, Read::Tree, tree(&[("100644", "x", X)])),
        x_dir(),
    ];
    let (asked, reach) = drive(&[T, E], &bodies, false);

    assert_eq!(asked, [vec![T, E], vec![X, B]]);
    assert_eq!(reached(&reach, &[B, X, C]), [true, true, true]);
}

#[test]
fn an_id_met_as_a_file_is_asked_for_when_a_commit_names_it_as_its_tree_or_a_parent() {
    // T names X and B as files; the commit A names X as its tree and B as its parent.
    let bodies = [
        (
            T,
            Read::Tree,
            tree(&[("100644", "b", B), ("100644", "x", X)]),
        ),
        (A, Read::Commit, commit(X, &[B])),
        (B, Read::Commit, commit(E, &[])),
        x_dir(),
    ];
    let (asked, reach) = drive(&[T, A], &bodies, false);

    assert_eq!(asked, [vec![T, A], vec![X, B], vec![E]]);
    assert_eq!(reached(&reach, &[X, B, C, E]), [true, true, true, true]);
}

#[test]
fn an_id_met_as_a_file_is_asked_for_when_a_tag_names_it() {
    let bodies = [
        (T, Read::Tree, tree(&[("100644", "x", X)])),
        (A, Read::Tag, tag(X, "blob")),
        x_dir(),
    ];
    let (asked, reach) = drive(&[T, A], &bodies, false);

    assert_eq!(asked, [vec![T, A], vec![X]]);
    assert_eq!(reached(&reach, &[X, C]), [true, true]);
}

#[test]
fn a_finished_walk_lists_what_it_reached_in_id_order_each_asked_for_or_only_met() {
    // T names B and X as files; the tag A names X, which is then asked for and names C.
    let bodies = [
        (
            T,
            Read::Tree,
            tree(&[("100644", "b", B), ("100644", "x", X)]),
        ),
        (A, Read::Tag, tag(X, "blob")),
        x_dir(),
    ];
    let (_, reach) = drive(&[T, A], &bodies, false);
    let ids: Vec<(ObjectId, Seen)> = reach.ids().unwrap().collect();

    assert_eq!(
        ids,
        [
            (T, Seen::Asked),
            (X, Seen::Asked),
            (A, Seen::Asked),
            (B, Seen::Met),
            (C, Seen::Met),
        ]
    );
    // One id at a time, for a caller that cannot keep the listing: the same, and nothing
    // for an id the walk did not reach.
    assert_eq!(
        [T, X, A, B, C, D].map(|id| reach.seen(&id)),
        [
            Ok(Some(Seen::Asked)),
            Ok(Some(Seen::Asked)),
            Ok(Some(Seen::Asked)),
            Ok(Some(Seen::Met)),
            Ok(Some(Seen::Met)),
            Ok(None),
        ]
    );
}

#[test]
fn a_walk_lists_what_it_reached_only_once_it_is_done_and_never_after_an_error() {
    let mut reach = walk(Scope::Everything, &[], A);

    assert_eq!(reach.ids().err(), Some(WalkError::Unfinished));
    assert_eq!(reach.seen(&A), Err(WalkError::Unfinished));
    look(&mut reach, 400);
    assert_eq!(reach.ids().err(), Some(WalkError::Unfinished));
    assert_eq!(reach.seen(&A), Err(WalkError::Unfinished));

    let body = wide_tree();
    let mut broken = Reach::new(&[], Scope::Everything, Limits { max_bytes: 20_000 }).unwrap();

    broken.tips(&[T]).unwrap();
    look(&mut broken, 400);
    assert!(broken.answer(T, Found::Body(Read::Tree, &body)).is_err());
    assert_eq!(broken.ids().err(), Some(WalkError::Broken));
    assert_eq!(broken.seen(&T), Err(WalkError::Broken));
}

/// Drives a walk over history for `targets` from `refs` as select.ts's `reached` does, on the
/// stored commits `store`, charging each body's length to `left`, the fetch's `reach` it
/// shares with any walk before or after: each step's ids are looked up, the rows found come
/// back sorted by id (as SQLite's search of `oid IN (...)` by its key gives them), are
/// charged in that order up to the first that does not fit, and are answered with their
/// bodies in that order; then the one that did not fit as `Spent`, or else the ids not found
/// as missing. Returns the asks, and the walk once done.
fn select_walk(
    targets: &[ObjectId],
    refs: &[ObjectId],
    store: &[(ObjectId, Vec<u8>)],
    left: &mut usize,
) -> (Vec<Vec<ObjectId>>, Reach) {
    let mut reach = Reach::new(targets, Scope::History, NO_LIMIT).unwrap();
    let mut asked = Vec::new();

    reach.tips(refs).unwrap();

    while let Ask::Look(ids) = reach.step(400).unwrap() {
        let ids = ids.to_vec();
        let mut rows: Vec<&(ObjectId, Vec<u8>)> =
            store.iter().filter(|(id, _)| ids.contains(id)).collect();

        rows.sort_by_key(|(id, _)| *id);

        // `findIndex` over `meter.take`: each taken in turn, up to the first that fails.
        let fits = rows
            .iter()
            .position(|(_, body)| match left.checked_sub(body.len()) {
                Some(rest) => {
                    *left = rest;
                    false
                }
                None => true,
            })
            .unwrap_or(rows.len());

        for (id, body) in &rows[..fits] {
            reach.answer(*id, Found::Body(Read::Commit, body)).unwrap();
        }

        match rows.get(fits) {
            Some((id, _)) => reach.answer(*id, Found::Spent).unwrap(),
            None => {
                for &id in ids.iter().filter(|id| !rows.iter().any(|(r, _)| r == *id)) {
                    reach.answer(id, Found::Missing).unwrap();
                }
            }
        }

        asked.push(ids);
    }

    (asked, reach)
}

#[test]
fn a_fetchs_two_walks_over_history_share_one_reach_as_the_typescripts_have_and_send_do() {
    let [r2, r1] = [nth(0x10, 0), nth(0x11, 0)];
    let [pa, pb, pc, m] = [nth(0x20, 0), nth(0x21, 0), nth(0x22, 0), nth(0x23, 0)];
    let [qa, qb, qc] = [nth(0x30, 0), nth(0x31, 0), nth(0x32, 0)];
    // M is named and not stored.
    let store = [
        (r1, commit(T, &[pb, m, pa])),
        (r2, commit(T, &[pc])),
        (pa, commit(T, &[qa])),
        (pb, commit(T, &[qb])),
        (pc, commit(T, &[qc])),
    ];
    let size = |id: ObjectId| store.iter().find(|(s, _)| *s == id).unwrap().1.len();
    let reach = 2 * (size(r1) + size(r2)) + size(pa) + size(pb) - 1;
    let mut left = reach;

    // `have`, for the target Pc. The refs page holds R1 and R2: frontier = [R1, R2], left =
    // {Pc}. Its one chunk is looked up, the rows come as [R2, R1], both are taken from
    // `reach`, and `d.objects` yields R2 then R1: R2 names Pc, so left is empty. The `while`
    // then stops: `reach` has R1 and R2 taken.
    let (asked, have) = select_walk(&[pc], &[r1, r2], &store, &mut left);

    assert_eq!(asked, [vec![r1, r2]]);
    assert_eq!(have.reached(&pc), Ok(true));
    assert_eq!(left, reach - size(r1) - size(r2));

    // `send`'s `unreachable`, for the target Qa, on what is left. Level 1 as before: R2 is
    // read first, so the next frontier is [Pc, Pb, M, Pa], R2's parent then R1's, not the
    // order the chunk was handed out in. Level 2's rows come as [Pa, Pb, Pc] (M is not
    // stored): Pa is taken, Pb does not fit, so `findIndex` = 1 and `spent`. `d.objects` of
    // [Pa] yields Pa, which names Qa: left is empty, and the `for` breaks. What is left of
    // `reach` is one byte short of Pb.
    let (asked, send) = select_walk(&[qa], &[r1, r2], &store, &mut left);

    assert_eq!(asked, [vec![r1, r2], vec![pc, pb, m, pa]]);
    assert_eq!(send.reached(&qa), Ok(true));
    assert_eq!(left, size(pb) - 1);
}

/// A store made by hand: each object's id, type and body.
type Store = Vec<(ObjectId, ObjectType, Vec<u8>)>;

/// A walk over everything from `refs`, driven as gc's driver drives it: each id handed out
/// looked up in `store`, a blob answered unread, a commit, a tree or a tag with its body, and
/// an id the store lacks as missing.
fn gc_walk(store: &Store, refs: &[ObjectId]) -> Reach {
    let mut reach = Reach::new(&[], Scope::Everything, NO_LIMIT).unwrap();

    reach.tips(refs).unwrap();

    loop {
        let ids = match reach.step(400).unwrap() {
            Ask::Look(ids) => ids.to_vec(),
            Ask::Wait => panic!("a wait with every id answered"),
            Ask::Done => return reach,
        };

        for id in ids {
            let found = match store.iter().find(|(i, ..)| *i == id) {
                None => Found::Missing,
                Some((_, ObjectType::Blob, _)) => Found::Unread(ObjectType::Blob),
                Some((_, ObjectType::Commit, body)) => Found::Body(Read::Commit, body),
                Some((_, ObjectType::Tree, body)) => Found::Body(Read::Tree, body),
                Some((_, ObjectType::Tag, body)) => Found::Body(Read::Tag, body),
            };

            reach.answer(id, found).unwrap();
        }
    }
}

/// gc's verdict on every object of `store`, in its order.
fn marks(reach: &mut Reach, store: &Store) -> Vec<Result<Verdict, WalkError>> {
    store
        .iter()
        .map(|(id, kind, _)| reach.mark(id, *kind))
        .collect()
}

#[test]
fn gc_keeps_what_the_refs_reach_through_trees_and_tags_and_calls_the_rest_dead() {
    // A ref at the tag G of the commit A, whose tree T holds the file X and the directory D,
    // which holds the file E. The commit B, the tree C and the blob Z nothing reaches.
    let g = ObjectId([0x60; 20]);
    let z = ObjectId([0x20; 20]);
    let store: Store = vec![
        (g, ObjectType::Tag, tag(A, "commit")),
        (A, ObjectType::Commit, commit(T, &[])),
        (
            T,
            ObjectType::Tree,
            tree(&[("40000", "d", D), ("100644", "x", X)]),
        ),
        (D, ObjectType::Tree, tree(&[("100755", "e", E)])),
        (X, ObjectType::Blob, Vec::new()),
        (E, ObjectType::Blob, Vec::new()),
        (B, ObjectType::Commit, commit(T, &[A])),
        (C, ObjectType::Tree, tree(&[("100644", "z", z)])),
        (z, ObjectType::Blob, Vec::new()),
    ];
    let mut reach = gc_walk(&store, &[g]);
    let (live, dead) = (Ok(Verdict::Live), Ok(Verdict::Dead));

    assert_eq!(
        marks(&mut reach, &store),
        [live, live, live, live, live, live, dead, dead, dead]
    );
    // Asking changes nothing: the walk says the same again.
    let first = marks(&mut reach, &store);

    assert_eq!(marks(&mut reach, &store), first);
}

#[test]
fn a_stored_commit_tree_or_tag_that_trees_name_only_as_a_file_stops_gc() {
    // The tree T names, as files, the blob X, the tree D (which holds E), the commit B and
    // the tag G: only stored data a push would have refused holds such a tree.
    let g = ObjectId([0x60; 20]);
    let store: Store = vec![
        (A, ObjectType::Commit, commit(T, &[])),
        (
            T,
            ObjectType::Tree,
            tree(&[
                ("100644", "b", B),
                ("100644", "d", D),
                ("120000", "g", g),
                ("100644", "x", X),
            ]),
        ),
        (X, ObjectType::Blob, Vec::new()),
        (D, ObjectType::Tree, tree(&[("100644", "e", E)])),
        (E, ObjectType::Blob, Vec::new()),
        (B, ObjectType::Commit, commit(D, &[])),
        (g, ObjectType::Tag, tag(D, "tree")),
    ];
    let mut reach = gc_walk(&store, &[A]);
    let unfollowed = |id, kind| Err(WalkError::Unfollowed { id, kind });

    assert_eq!(
        marks(&mut reach, &store),
        [
            Ok(Verdict::Live),
            Ok(Verdict::Live),
            Ok(Verdict::Live),
            unfollowed(D, ObjectType::Tree),
            // E was not met: what is below D was not read, which is why gc must stop.
            Ok(Verdict::Dead),
            unfollowed(B, ObjectType::Commit),
            unfollowed(g, ObjectType::Tag),
        ]
    );

    let refused = WalkError::Unfollowed {
        id: D,
        kind: ObjectType::Tree,
    };

    assert_eq!(refused.code(), "walk.unfollowed");
    assert_eq!(refused.blame(), grove_format::Blame::Input);
    assert!(!refused.is_limit());
    assert_eq!(
        refused.to_string(),
        format!("tree {D} is named only as a file: what is below it was not met")
    );
    // The refusal breaks nothing: the walk still says what it reached.
    assert_eq!(reach.check_finished(), Ok(()));
    assert_eq!(reached(&reach, &[D, E]), [true, false]);
}

#[test]
fn an_id_a_tree_names_as_a_file_and_another_as_a_directory_is_read_and_kept_with_what_is_below_it()
{
    // T names D as a file; T's directory S, read a level later, names D as a directory.
    let s = ObjectId([0x50; 20]);
    let store: Store = vec![
        (A, ObjectType::Commit, commit(T, &[])),
        (
            T,
            ObjectType::Tree,
            tree(&[("100644", "d", D), ("40000", "s", s)]),
        ),
        (s, ObjectType::Tree, tree(&[("40000", "d", D)])),
        (D, ObjectType::Tree, tree(&[("100644", "e", E)])),
        (E, ObjectType::Blob, Vec::new()),
    ];
    let mut reach = gc_walk(&store, &[A]);

    assert_eq!(marks(&mut reach, &store), [Ok(Verdict::Live); 5]);
    assert_eq!(reach.seen(&D), Ok(Some(Seen::Asked)));
}

#[test]
fn each_verdict_given_is_one_more_of_the_walks_work_and_one_refused_too_but_none_for_a_walk_that_gives_none()
 {
    // The ref at A, whose tree T names the file X and the tree C as a file.
    let store: Store = vec![
        (A, ObjectType::Commit, commit(T, &[])),
        (
            T,
            ObjectType::Tree,
            tree(&[("100644", "c", C), ("100644", "x", X)]),
        ),
        (X, ObjectType::Blob, Vec::new()),
        (C, ObjectType::Tree, Vec::new()),
        (B, ObjectType::Commit, commit(T, &[])),
    ];
    let mut reach = gc_walk(&store, &[A]);
    let walked = reach.work();
    let verdicts: Vec<_> = [
        (A, ObjectType::Commit),
        (X, ObjectType::Blob),
        (B, ObjectType::Commit),
        (C, ObjectType::Tree),
    ]
    .iter()
    .map(|(id, kind)| (reach.mark(id, *kind), reach.work() - walked))
    .collect();

    assert_eq!(
        verdicts,
        [
            (Ok(Verdict::Live), 1),
            (Ok(Verdict::Live), 2),
            (Ok(Verdict::Dead), 3),
            (
                Err(WalkError::Unfollowed {
                    id: C,
                    kind: ObjectType::Tree
                }),
                4
            ),
        ]
    );

    let mut unfinished = walk(Scope::Everything, &[], A);
    let taken = unfinished.work();

    assert_eq!(
        unfinished.mark(&A, ObjectType::Commit),
        Err(WalkError::Unfinished)
    );
    assert_eq!(unfinished.work(), taken);
}

#[test]
fn a_walk_over_history_unfinished_or_broken_gives_no_verdict() {
    let mut history = walk(Scope::History, &[], A);

    let out = look(&mut history, 400);

    finish(&mut history, &out);
    assert_eq!(history.check_finished(), Ok(()));
    assert_eq!(
        history.mark(&A, ObjectType::Commit),
        Err(WalkError::NotEverything)
    );
    assert_eq!(history.check_marking(), Err(WalkError::NotEverything));
    assert_eq!(WalkError::NotEverything.code(), "walk.not_everything");
    assert_eq!(WalkError::NotEverything.blame(), grove_format::Blame::Host);

    let mut unfinished = walk(Scope::Everything, &[], A);

    assert_eq!(
        unfinished.mark(&A, ObjectType::Commit),
        Err(WalkError::Unfinished)
    );
    look(&mut unfinished, 400);
    assert_eq!(
        unfinished.mark(&B, ObjectType::Blob),
        Err(WalkError::Unfinished)
    );
    assert_eq!(unfinished.check_marking(), Err(WalkError::Unfinished));
    // Asked too soon, it goes on, and then answers.
    finish(&mut unfinished, &[A]);
    assert_eq!(unfinished.check_marking(), Ok(()));
    assert_eq!(unfinished.mark(&A, ObjectType::Commit), Ok(Verdict::Live));

    let mut broken = walk(Scope::Everything, &[], T);

    look(&mut broken, 400);
    assert!(
        broken
            .answer(T, Found::Body(Read::Tree, b"40000 d"))
            .is_err()
    );
    assert_eq!(broken.mark(&T, ObjectType::Tree), Err(WalkError::Broken));
    assert_eq!(broken.check_marking(), Err(WalkError::Broken));
}
