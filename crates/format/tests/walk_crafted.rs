//! `walk::Reach` given objects and answers made by hand: what each type of body names in each
//! scope, bodies that cannot be read, answers the walk did not ask for, refs handed in late, a
//! spent budget and a limit. No git: these run on 32 bits too. The walks over repositories git
//! made are in `walk_reach.rs`.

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
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, WalkError};

const NO_LIMIT: Limits = Limits {
    max_bytes: usize::MAX,
};

const A: ObjectId = ObjectId([0xa0; 20]);
const B: ObjectId = ObjectId([0xb0; 20]);
const C: ObjectId = ObjectId([0xc0; 20]);
const D: ObjectId = ObjectId([0xd0; 20]);
const E: ObjectId = ObjectId([0xe0; 20]);
const T: ObjectId = ObjectId([0x70; 20]);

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
    assert!(!reach.reached(&T));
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
fn a_tree_names_its_directories_to_ask_for_and_its_files_to_meet_and_no_submodule() {
    let mut reach = walk(Scope::Everything, &[], T);
    // A directory as git writes it and one with a leading zero; a file, an executable and a
    // link; a submodule's commit, and a mode of no type, which git reads as one.
    let body = tree(&[
        ("40000", "d", A),
        ("040000", "e", B),
        ("100644", "f", C),
        ("100755", "g", D),
        ("120000", "h", E),
        ("160000", "s", ObjectId([1; 20])),
        ("777", "x", ObjectId([2; 20])),
    ]);

    assert_eq!(look(&mut reach, 400), [T]);
    reach.answer(T, Found::Body(Read::Tree, &body)).unwrap();
    assert_eq!(look(&mut reach, 400), [A, B]);

    let met = [C, D, E, ObjectId([1; 20]), ObjectId([2; 20])].map(|id| reach.reached(&id));

    assert_eq!(met, [true, true, true, false, false]);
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
    assert!(!trees.reached(&C));

    // Over everything the tag's blob is met, not asked for.
    let mut everything = walk(Scope::Everything, &[], A);

    look(&mut everything, 400);
    everything
        .answer(A, Found::Body(Read::Tag, &blob_tag))
        .unwrap();
    assert!(matches!(everything.step(400).unwrap(), Ask::Done));
    assert!(everything.reached(&B));
}

#[test]
fn an_object_answered_without_its_body_names_nothing() {
    for found in [
        Found::Missing,
        Found::Whole(ObjectType::Commit),
        Found::Unread(ObjectType::Blob),
    ] {
        let mut reach = walk(Scope::Everything, &[], A);

        look(&mut reach, 400);
        reach.answer(A, found).unwrap();
        assert!(matches!(reach.step(400).unwrap(), Ask::Done), "{found:?}");
        assert!(reach.reached(&A));
    }
}

#[test]
fn a_body_that_cannot_be_read_is_an_error_saying_which_object_and_where() {
    let cases: [(Scope, Read, &[u8], WalkError); 4] = [
        (
            Scope::History,
            Read::Commit,
            b"tree 1234\n\n",
            WalkError::BadCommit {
                id: A,
                error: ObjectError::BadCommit { offset: 0 },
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
    let mut reach = walk(Scope::History, &[E], A);
    let body = commit(T, &[B, C]);
    let unasked = |id| Err(WalkError::Unasked { id });

    // Before it is handed out, a second time, an id never met, and one of the next level.
    assert_eq!(reach.answer(A, Found::Missing), unasked(A));
    look(&mut reach, 400);
    reach.answer(A, Found::Body(Read::Commit, &body)).unwrap();
    assert_eq!(reach.answer(A, Found::Missing), unasked(A));
    assert_eq!(reach.answer(D, Found::Missing), unasked(D));
    assert_eq!(reach.answer(B, Found::Missing), unasked(B));
    assert_eq!(look(&mut reach, 1), [B]);
    assert_eq!(reach.answer(C, Found::Missing), unasked(C));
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
fn tips_say_when_every_target_is_met_and_the_walk_then_has_nothing_to_do() {
    let mut reach = Reach::new(&[B, A, B], Scope::History, NO_LIMIT).unwrap();

    assert!(!reach.tips(&[C, A]).unwrap());
    assert!(reach.tips(&[B]).unwrap());
    assert!(matches!(step(&mut reach), Ask::Done));

    let mut none = Reach::new(&[], Scope::History, NO_LIMIT).unwrap();

    assert!(none.tips(&[]).unwrap());
    assert!(matches!(step(&mut none), Ask::Done));

    // Over everything the walk goes on to the end, whatever the targets.
    let mut everything = Reach::new(&[A], Scope::Everything, NO_LIMIT).unwrap();

    assert!(everything.tips(&[A]).unwrap());
    assert_eq!(look(&mut everything, 400), [A]);
}

#[test]
fn a_spent_budget_ends_the_walk_and_answers_still_out_are_taken() {
    let mut reach = Reach::new(&[E], Scope::History, NO_LIMIT).unwrap();
    let c = commit(T, &[D]);

    reach.tips(&[A, B, C]).unwrap();
    look(&mut reach, 400);
    reach.answer(A, Found::Spent).unwrap();
    reach.answer(C, Found::Body(Read::Commit, &c)).unwrap();
    assert!(!reach.reached(&D));
    assert!(matches!(step(&mut reach), Ask::Done));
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
    let many: Vec<ObjectId> = (0..1000u32)
        .map(|n| {
            let mut id = [0; 20];

            id[..4].copy_from_slice(&n.to_be_bytes());
            ObjectId(id)
        })
        .collect();
    let too_large = WalkError::TooLarge { max: max_bytes };

    assert_eq!(
        Reach::new(&many, Scope::History, limits).err(),
        Some(too_large)
    );

    let mut reach = Reach::new(&[E], Scope::History, limits).unwrap();

    assert_eq!(reach.tips(&many), Err(too_large));
    assert!(too_large.is_limit());
}
