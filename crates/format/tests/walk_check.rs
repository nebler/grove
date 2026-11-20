//! `walk::Check` given objects and answers made by hand: what each problem refuses and in which
//! words, which problem a root gets when there are several, where the walk stops, what several
//! roots share, what a root lists as checked and says it reached, the protocol's edges (ids a
//! step at a time, answers held back, unasked, twice, a root too soon, a step with no root),
//! errors that break it, its limit, and its work, counted. No git: these run on 32 bits too.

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
use grove_format::fsck::{FsckError, Special, SpecialFile};
use grove_format::object::{Entry, ObjectId, ObjectType, encode_tree};
use grove_format::walk::{
    Check, CheckStep, Found, Keep, Limits, Problem, Read, Refusal, SpecialFound, WalkError,
};
use std::cell::RefCell;
use std::collections::BTreeMap;

const NO_LIMIT: Limits = Limits {
    max_bytes: usize::MAX,
};

const B: ObjectId = ObjectId([0xb0; 20]);
const B2: ObjectId = ObjectId([0xb2; 20]);
const C: ObjectId = ObjectId([0xc0; 20]);
const C2: ObjectId = ObjectId([0xc2; 20]);
const P: ObjectId = ObjectId([0x90; 20]);
const P2: ObjectId = ObjectId([0x92; 20]);
const S: ObjectId = ObjectId([0x50; 20]);
const T: ObjectId = ObjectId([0x70; 20]);
const T2: ObjectId = ObjectId([0x72; 20]);
const G: ObjectId = ObjectId([0x60; 20]);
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

/// A tree of `entries` as they are given, which `encode_tree` would sort.
fn raw_tree(entries: &[(&str, &str, ObjectId)]) -> Vec<u8> {
    let mut body = Vec::new();

    for (mode, name, id) in entries {
        body.extend_from_slice(format!("{mode} {name}\0").as_bytes());
        body.extend_from_slice(&id.0);
    }

    body
}

/// Where the driver has an object.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum At {
    /// In the push's memory, in quarantine: answered at once.
    Pushed,
    /// Stored, in quarantine: answered when the walk waits.
    Quarantined,
    /// Stored and out of quarantine: answered when the walk waits.
    Out,
}

struct Object {
    kind: ObjectType,
    body: Vec<u8>,
    at: At,
}

/// The objects, and the verdicts the store keeps on blobs as special files: `None` for no
/// problem, or the problem's text. The check's new verdicts are kept as they come.
#[derive(Default)]
struct Store(
    BTreeMap<ObjectId, Object>,
    RefCell<BTreeMap<(ObjectId, bool), Option<String>>>,
);

/// A special file's kind as a key: true for `.gitmodules`.
fn modules(kind: Special) -> bool {
    match kind {
        Special::Gitmodules => true,
        Special::Gitattributes => false,
    }
}

impl Store {
    fn put(&mut self, id: ObjectId, kind: ObjectType, body: Vec<u8>, at: At) -> &mut Self {
        self.0.insert(id, Object { kind, body, at });
        self
    }

    fn blob(&mut self, id: ObjectId, at: At) -> &mut Self {
        self.put(id, ObjectType::Blob, b"x\n".to_vec(), at)
    }

    /// What the store answers for `id`, as connected.ts's driver would.
    fn found(&self, id: ObjectId) -> Found<'_> {
        match self.0.get(&id) {
            None => Found::Missing,
            Some(o) => match (o.at, o.kind) {
                (At::Out, kind) => Found::Whole(kind),
                (At::Pushed | At::Quarantined, ObjectType::Blob) => Found::Unread(ObjectType::Blob),
                (At::Pushed | At::Quarantined, ObjectType::Commit) => {
                    Found::Body(Read::Commit, &o.body)
                }
                (At::Pushed | At::Quarantined, ObjectType::Tree) => {
                    Found::Body(Read::Tree, &o.body)
                }
                (At::Pushed | At::Quarantined, ObjectType::Tag) => Found::Body(Read::Tag, &o.body),
            },
        }
    }

    fn pushed(&self, id: ObjectId) -> bool {
        self.0.get(&id).is_some_and(|o| o.at == At::Pushed)
    }

    fn keep(&self, id: ObjectId, kind: Special, problem: Option<&str>) {
        self.1
            .borrow_mut()
            .insert((id, modules(kind)), problem.map(str::to_owned));
    }

    /// Answers each special file as `checkSpecial` does: the verdict kept, or the blob's bytes
    /// (none for a blob it does not have), and writes what the check says to keep, whatever it
    /// was answered: a driver that writes every row the check gives.
    fn answer_specials(&self, check: &mut Check, files: &[SpecialFile]) {
        for f in files {
            let kept = self.1.borrow().get(&(f.id, modules(f.kind))).cloned();
            let keep = match &kept {
                Some(problem) => {
                    check.special(f.id, f.kind, SpecialFound::Kept(problem.as_deref()))
                }
                None => {
                    let bytes = self.0.get(&f.id).map_or(&[][..], |o| &o.body);

                    check.special(f.id, f.kind, SpecialFound::Body(bytes))
                }
            }
            .unwrap();

            match keep {
                Keep::Nothing => {}
                Keep::NoProblem => self.keep(f.id, f.kind, None),
                Keep::Problem(e) => self.keep(f.id, f.kind, Some(&e.to_string())),
            }
        }
    }
}

/// What a step said, as the driver saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Asked {
    Look(Vec<ObjectId>),
    Wait,
    Special(Vec<SpecialFile>),
}

/// Drives `check` to the verdict of the root it was handed, as the store's driver will: the
/// push's own objects answered at once, the rest held back until the walk waits, then answered
/// 400 at a time, and its special files as `checkSpecial` does. Returns what each step asked
/// and the verdict, in words.
fn drive(check: &mut Check, store: &Store, max_ids: usize) -> (Vec<Asked>, Result<(), String>) {
    let mut asked = Vec::new();
    let mut held: Vec<ObjectId> = Vec::new();

    loop {
        let ids = match check.step(max_ids).unwrap() {
            CheckStep::Look(ids) => ids.to_vec(),
            CheckStep::Wait => {
                asked.push(Asked::Wait);
                assert!(!held.is_empty(), "a wait with nothing held back");

                for part in std::mem::take(&mut held).chunks(400) {
                    for &id in part {
                        check.answer(id, store.found(id)).unwrap();
                    }
                }

                continue;
            }
            CheckStep::Special(files) => {
                let files = files.to_vec();

                asked.push(Asked::Special(files.clone()));
                store.answer_specials(check, &files);
                continue;
            }
            CheckStep::Settled(verdict) => return (asked, verdict.map_err(|r| r.to_string())),
        };

        asked.push(Asked::Look(ids.clone()));

        for id in ids {
            if store.pushed(id) {
                check.answer(id, store.found(id)).unwrap();
            } else {
                held.push(id);
            }
        }
    }
}

/// The verdict on one root, from a new check, in words.
fn verdict(store: &Store, root: ObjectId, must_be: Option<ObjectType>) -> String {
    let mut check = Check::new(NO_LIMIT);

    check.root(root, must_be).unwrap();

    drive(&mut check, store, 400)
        .1
        .err()
        .unwrap_or_else(|| "ok".to_owned())
}

/// The design's example: a push of C (tree T, parent P out of quarantine), T (B `a.txt`, S
/// `src`), S (B2) and the blobs.
fn example() -> Store {
    let mut store = Store::default();

    store
        .put(C, ObjectType::Commit, commit(T, &[P]), At::Pushed)
        .put(
            T,
            ObjectType::Tree,
            tree(&[("100644", "a.txt", B), ("40000", "src", S)]),
            At::Pushed,
        )
        .put(
            S,
            ObjectType::Tree,
            tree(&[("100644", "b", B2)]),
            At::Pushed,
        )
        .blob(B, At::Pushed)
        .blob(B2, At::Pushed)
        .put(P, ObjectType::Commit, commit(T2, &[P2]), At::Out);
    store
}

#[test]
fn a_whole_push_is_settled_whole_with_its_asks_in_walkgraphs_order() {
    let store = example();
    let mut check = Check::new(NO_LIMIT);

    check.root(C, Some(ObjectType::Commit)).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 400);

    // The last name first, as walkGraph's stack pops them: P before T, S before B. P is not
    // the push's: held back until the walk waits. Nothing below P is asked for.
    assert_eq!(
        asked,
        [
            Asked::Look(vec![C]),
            Asked::Look(vec![P, T]),
            Asked::Look(vec![S, B]),
            Asked::Look(vec![B2]),
            Asked::Wait,
        ]
    );
    assert_eq!(verdict, Ok(()));
    assert_eq!(check.checked().unwrap(), [C, T, S, B2, B]);
    assert_eq!(
        [C, P, T, S, B, B2, T2, P2].map(|id| check.reached(&id).unwrap()),
        [true, true, true, true, true, true, false, false]
    );
}

#[test]
fn with_one_id_a_step_the_asks_are_walkgraphs_one_by_one() {
    let store = example();
    let mut check = Check::new(NO_LIMIT);

    check.root(C, Some(ObjectType::Commit)).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 1);

    assert_eq!(
        asked,
        [
            Asked::Look(vec![C]),
            Asked::Look(vec![P]),
            Asked::Look(vec![T]),
            Asked::Look(vec![S]),
            Asked::Look(vec![B2]),
            Asked::Look(vec![B]),
            Asked::Wait,
        ]
    );
    assert_eq!(verdict, Ok(()));
}

#[test]
fn a_missing_object_refuses_what_names_it_in_the_typescripts_words() {
    // Each a push of C over a tree T (when given), in which one object is missing.
    let cases = [
        (commit(T, &[]), None, format!("missing tree {T}")),
        (
            commit(T, &[P]),
            Some(tree(&[])),
            format!("missing commit {P}"),
        ),
        (
            commit(T, &[]),
            Some(tree(&[("100644", "a", B)])),
            format!("missing blob {B}"),
        ),
        (
            commit(T, &[]),
            Some(tree(&[("40000", "d", S)])),
            format!("missing tree {S}"),
        ),
    ];

    for (top, below, words) in cases {
        let mut store = Store::default();

        store.put(C, ObjectType::Commit, top, At::Pushed);

        if let Some(t) = below {
            store.put(T, ObjectType::Tree, t, At::Pushed);
        }

        assert_eq!(verdict(&store, C, Some(ObjectType::Commit)), words);
    }

    let mut store = Store::default();

    store
        .put(X, ObjectType::Tag, tag(C, "commit"), At::Pushed)
        .put(G, ObjectType::Tag, tag(T, "tree"), At::Pushed);
    assert_eq!(verdict(&store, X, None), format!("missing commit {C}"));
    assert_eq!(verdict(&store, G, None), format!("missing tree {T}"));
    // A root itself: as anything, or as the commit a branch must name.
    assert_eq!(verdict(&store, C, None), format!("missing object {C}"));
    assert_eq!(
        verdict(&store, C, Some(ObjectType::Commit)),
        format!("missing commit {C}")
    );
}

#[test]
fn an_object_of_another_type_than_its_name_says_refuses_what_names_it() {
    let mut store = Store::default();

    store
        .put(C, ObjectType::Commit, commit(B, &[]), At::Pushed)
        .put(C2, ObjectType::Commit, commit(T, &[T]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[]), At::Pushed)
        .put(
            T2,
            ObjectType::Tree,
            tree(&[("100644", "f", T), ("40000", "g", B)]),
            At::Pushed,
        )
        .put(S, ObjectType::Tree, tree(&[("40000", "g", B)]), At::Pushed)
        .put(X, ObjectType::Tag, tag(T, "commit"), At::Pushed)
        .blob(B, At::Out);

    let cases = [
        (
            C,
            Some(ObjectType::Commit),
            format!("{B} is a blob, not a tree"),
        ),
        (
            C2,
            Some(ObjectType::Commit),
            format!("{T} is a tree, not a commit"),
        ),
        (T2, None, format!("{T} is a tree, not a blob")),
        (S, None, format!("{B} is a blob, not a tree")),
        (X, None, format!("{T} is a tree, not a commit")),
        // A root under refs/heads/ must be a commit; another may be anything.
        (
            T,
            Some(ObjectType::Commit),
            format!("{T} is a tree, not a commit"),
        ),
        (T, None, "ok".to_owned()),
        (B, None, "ok".to_owned()),
    ];

    for (root, must_be, words) in cases {
        assert_eq!(verdict(&store, root, must_be), words, "{root}");
    }
}

#[test]
fn an_object_gits_check_refuses_refuses_what_reaches_it_with_the_checks_words_at_any_depth() {
    let unsorted = raw_tree(&[("100644", "b", B), ("100644", "a", B)]);
    let no_author = format!("tree {T}\ncommitter a <a> 1 +0000\n\nm\n").into_bytes();
    let bad_tag = format!("object {C}\ntype commit\n\nm\n").into_bytes();

    for depth in 0..3 {
        let mut store = Store::default();
        // A chain of `depth` commits above the commit whose tree is unsorted.
        let mut top = C;

        store
            .put(C, ObjectType::Commit, commit(T, &[]), At::Pushed)
            .put(T, ObjectType::Tree, unsorted.clone(), At::Quarantined)
            .blob(B, At::Pushed);

        for d in 0..depth {
            let id = ObjectId([0x10 + d; 20]);

            store.put(id, ObjectType::Commit, commit(T2, &[top]), At::Pushed);
            top = id;
        }

        store.put(T2, ObjectType::Tree, tree(&[]), At::Pushed);
        assert_eq!(
            verdict(&store, top, Some(ObjectType::Commit)),
            format!("tree {T}: entries not sorted"),
            "{depth}"
        );
    }

    let mut store = Store::default();

    store.put(C, ObjectType::Commit, no_author, At::Pushed).put(
        X,
        ObjectType::Tag,
        bad_tag,
        At::Pushed,
    );
    assert_eq!(
        verdict(&store, C, None),
        format!("commit {C}: missing author line")
    );
    assert_eq!(
        verdict(&store, X, None),
        format!("tag {X}: missing tag line")
    );
}

#[test]
fn a_root_is_refused_for_the_first_problem_in_name_order_its_objects_own_first() {
    let mut store = Store::default();

    // C's tree is fine but for its second entry; C's parent is missing: the tree's problem
    // comes first, as the tree is named first. C2's own check fails: that comes before any
    // problem below it.
    store
        .put(C, ObjectType::Commit, commit(T, &[P]), At::Pushed)
        .put(
            T,
            ObjectType::Tree,
            tree(&[("100644", "a", B), ("100644", "b", S), ("40000", "c", B2)]),
            At::Pushed,
        )
        .blob(B, At::Pushed)
        .blob(B2, At::Pushed)
        .put(
            C2,
            ObjectType::Commit,
            format!("tree {T}\nparent {P}\n").into_bytes(),
            At::Pushed,
        );

    assert_eq!(
        verdict(&store, C, Some(ObjectType::Commit)),
        format!("missing blob {S}")
    );
    assert_eq!(
        verdict(&store, C2, Some(ObjectType::Commit)),
        format!("commit {C2}: missing author line")
    );
}

#[test]
fn the_walk_stops_at_an_object_out_of_quarantine_and_reads_nothing_below_it() {
    let mut store = Store::default();

    // P is out of quarantine; what it names is not there, and is never asked for.
    store
        .put(C, ObjectType::Commit, commit(T, &[P]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[("40000", "d", S)]), At::Out)
        .put(P, ObjectType::Commit, commit(T2, &[P2]), At::Out);

    let mut check = Check::new(NO_LIMIT);

    check.root(C, Some(ObjectType::Commit)).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 400);

    assert_eq!(
        asked,
        [Asked::Look(vec![C]), Asked::Look(vec![P, T]), Asked::Wait]
    );
    assert_eq!(verdict, Ok(()));
    assert_eq!(check.checked().unwrap(), [C]);
    assert_eq!(
        [C, T, P, S, T2, P2].map(|id| check.reached(&id).unwrap()),
        [true, true, true, false, false, false]
    );
}

/// Each root in turn, as moveRefs checks them: the verdict of each, and what each whole one
/// checked.
fn roots(
    check: &mut Check,
    store: &Store,
    roots: &[(ObjectId, Option<ObjectType>)],
) -> Vec<Result<Vec<ObjectId>, String>> {
    roots
        .iter()
        .map(|&(root, must_be)| {
            check.root(root, must_be).unwrap();

            drive(check, store, 400)
                .1
                .map(|()| check.checked().unwrap().to_vec())
        })
        .collect()
}

#[test]
fn roots_share_one_graph_each_judged_on_its_own_and_none_lists_what_an_earlier_one_took_out() {
    let mut store = Store::default();

    // C2 is C with a missing parent; X a tag of C.
    store
        .put(C, ObjectType::Commit, commit(T, &[]), At::Pushed)
        .put(C2, ObjectType::Commit, commit(T, &[P]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[("100644", "a", B)]), At::Pushed)
        .blob(B, At::Pushed)
        .put(X, ObjectType::Tag, tag(C, "commit"), At::Pushed);

    let commit_ = Some(ObjectType::Commit);
    let mut check = Check::new(NO_LIMIT);

    assert_eq!(
        roots(
            &mut check,
            &store,
            &[
                (C2, commit_),
                (C, commit_),
                (X, None),
                (C, commit_),
                (C2, commit_)
            ]
        ),
        [
            Err(format!("missing commit {P}")),
            Ok(vec![C, T, B]),
            Ok(vec![X]),
            Ok(vec![]),
            Err(format!("missing commit {P}")),
        ]
    );
    // The last whole root, C again, took nothing out: it reached C alone, as the TypeScript
    // goes no further than an object out of quarantine.
    let mut again = Check::new(NO_LIMIT);

    roots(&mut again, &store, &[(C, commit_), (X, None)]);
    assert_eq!(
        [X, C, T, B].map(|id| again.reached(&id).unwrap()),
        [true, true, false, false]
    );
}

#[test]
fn good_and_bad_roots_in_any_order_each_get_their_own_verdict() {
    let mut store = Store::default();

    store
        .put(C, ObjectType::Commit, commit(T, &[]), At::Pushed)
        .put(C2, ObjectType::Commit, commit(T, &[P]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[]), At::Pushed);

    let good = (C, Some(ObjectType::Commit));
    let bad = (C2, Some(ObjectType::Commit));

    for order in [[good, bad, good], [bad, good, bad], [bad, bad, good]] {
        let got: Vec<bool> = roots(&mut Check::new(NO_LIMIT), &store, &order)
            .iter()
            .map(Result::is_ok)
            .collect();

        assert_eq!(got, order.map(|r| r == good), "{order:?}");
    }
}

#[test]
fn answers_may_come_in_any_order_and_be_held_back_until_the_walk_waits() {
    let mut store = Store::default();

    store
        .put(C, ObjectType::Commit, commit(T, &[P, P2]), At::Quarantined)
        .put(T, ObjectType::Tree, tree(&[]), At::Quarantined)
        .put(P, ObjectType::Commit, commit(T, &[]), At::Quarantined)
        .put(P2, ObjectType::Commit, commit(T, &[]), At::Out);

    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    assert_eq!(check.step(400).unwrap(), CheckStep::Look(&[C]));
    assert_eq!(check.step(400).unwrap(), CheckStep::Wait);
    check.answer(C, store.found(C)).unwrap();
    assert_eq!(check.step(400).unwrap(), CheckStep::Look(&[P2, P, T]));
    // The last first, the first held back past a step.
    check.answer(T, store.found(T)).unwrap();
    check.answer(P2, store.found(P2)).unwrap();
    assert_eq!(check.step(400).unwrap(), CheckStep::Wait);
    check.answer(P, store.found(P)).unwrap();
    assert_eq!(check.step(400).unwrap(), CheckStep::Settled(Ok(())));
    // Depth first, the last name first: P2 is out of quarantine, then P, then T below it.
    assert_eq!(check.checked().unwrap(), [C, P, T]);
}

#[test]
fn a_step_hands_out_at_most_max_ids_and_at_least_one() {
    let names: Vec<(String, ObjectId)> = (0..5u8)
        .map(|n| (format!("f{n}"), ObjectId([0x20 + n; 20])))
        .collect();
    let entries: Vec<(&str, &str, ObjectId)> = names
        .iter()
        .map(|(name, id)| ("100644", name.as_str(), *id))
        .collect();
    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();
    assert_eq!(check.step(0).unwrap(), CheckStep::Look(&[T]));
    check
        .answer(T, Found::Body(Read::Tree, &tree(&entries)))
        .unwrap();

    let sizes: Vec<usize> = [2, 0, 400]
        .iter()
        .map(|&max| match check.step(max).unwrap() {
            CheckStep::Look(ids) => ids.len(),
            CheckStep::Wait | CheckStep::Special(_) | CheckStep::Settled(_) => 0,
        })
        .collect();

    assert_eq!(sizes, [2, 1, 2]);
}

#[test]
fn an_answer_not_asked_for_or_given_twice_is_the_hosts_error_and_breaks_the_check() {
    let unasked = |check: &mut Check, id| check.answer(id, Found::Missing);

    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    assert_eq!(unasked(&mut check, C), Err(WalkError::Unasked { id: C }));
    assert_eq!(check.step(400), Err(WalkError::Broken));

    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    check.step(400).unwrap();
    assert_eq!(unasked(&mut check, X), Err(WalkError::Unasked { id: X }));

    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    check.step(400).unwrap();
    check.answer(C, Found::Missing).unwrap();

    let twice = unasked(&mut check, C);

    assert_eq!(twice, Err(WalkError::Unasked { id: C }));
    assert_eq!(twice.unwrap_err().blame(), grove_format::Blame::Host);
    assert_eq!(check.answer(C, Found::Missing), Err(WalkError::Broken));
}

#[test]
fn an_answer_that_would_stop_below_an_object_that_may_be_broken_is_refused() {
    for found in [
        Found::Spent,
        Found::Unread(ObjectType::Commit),
        Found::Unread(ObjectType::Tree),
        Found::Unread(ObjectType::Tag),
    ] {
        let mut check = Check::new(NO_LIMIT);

        check.root(C, None).unwrap();
        check.step(400).unwrap();
        assert_eq!(
            check.answer(C, found),
            Err(WalkError::Partial { id: C }),
            "{found:?}"
        );
        assert_eq!(check.step(400), Err(WalkError::Broken));
    }
}

#[test]
fn a_root_waits_for_the_last_to_be_settled_and_a_step_needs_a_root() {
    let mut check = Check::new(NO_LIMIT);

    assert_eq!(check.step(400), Err(WalkError::NoRoot));
    assert_eq!(check.root(C, None), Err(WalkError::Broken));

    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    assert_eq!(check.root(C2, None), Err(WalkError::RootOpen));
    assert_eq!(check.step(400), Err(WalkError::Broken));

    // Settled, the next may come; and a step after the verdict says it again.
    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    check.step(400).unwrap();
    check.answer(C, Found::Missing).unwrap();

    let missing: Result<(), Refusal<'_>> = Err(Refusal::Missing {
        id: C,
        named_as: None,
    });

    assert_eq!(check.step(400), Ok(CheckStep::Settled(missing)));
    assert_eq!(check.step(400), Ok(CheckStep::Settled(missing)));
    check.root(C, Some(ObjectType::Commit)).unwrap();
    assert_eq!(
        check.step(400),
        Ok(CheckStep::Settled(Err(Refusal::Missing {
            id: C,
            named_as: Some(ObjectType::Commit),
        })))
    );
}

#[test]
fn what_a_root_checked_and_reached_is_said_only_once_it_is_settled_whole() {
    let store = example();
    let mut check = Check::new(NO_LIMIT);

    assert_eq!(check.checked(), Err(WalkError::Unsettled));
    assert_eq!(check.reached(&C), Err(WalkError::Unsettled));
    check.root(C, None).unwrap();
    check.step(400).unwrap();
    assert_eq!(check.checked(), Err(WalkError::Unsettled));
    assert_eq!(check.reached(&C), Err(WalkError::Unsettled));
    check.answer(C, store.found(C)).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
    assert_eq!(check.checked().map(<[ObjectId]>::len), Ok(5));

    // Refused: nothing said.
    check.root(X, Some(ObjectType::Commit)).unwrap();
    assert_eq!(
        drive(&mut check, &store, 400).1,
        Err(format!("missing commit {X}"))
    );
    assert_eq!(check.checked(), Err(WalkError::Unsettled));
    assert_eq!(check.reached(&C), Err(WalkError::Unsettled));
    // Asking too soon breaks nothing.
    check.root(C, None).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
}

#[test]
fn after_an_error_the_check_is_broken_and_says_nothing() {
    let store = example();
    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
    check.root(C2, None).unwrap();
    check.step(400).unwrap();
    assert!(check.answer(X, Found::Missing).is_err());
    assert_eq!(check.step(400), Err(WalkError::Broken));
    assert_eq!(check.answer(C2, Found::Missing), Err(WalkError::Broken));
    assert_eq!(check.root(C, None), Err(WalkError::Broken));
    assert_eq!(check.checked(), Err(WalkError::Broken));
    assert_eq!(check.reached(&C), Err(WalkError::Broken));
    assert_eq!(check.forget(), Err(WalkError::Broken));
    assert_eq!(check.check_unbroken(), Err(WalkError::Broken));
}

#[test]
fn a_check_forgets_everything_it_met_and_refuses_answers_for_what_was_out() {
    let store = example();
    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));

    let held = check.bytes();

    check.root(C2, None).unwrap();
    check.step(400).unwrap();
    check.forget().unwrap();
    assert!(check.bytes() < held, "{} then {held}", check.bytes());
    assert_eq!(check.step(400), Err(WalkError::NoRoot));

    // C is walked again from nothing: checked again, as the TypeScript's cleared graph does.
    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
    check.root(C2, None).unwrap();
    check.step(400).unwrap();
    check.forget().unwrap();
    check.root(C, None).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
    assert_eq!(check.checked().map(<[ObjectId]>::len), Ok(5));
    assert_eq!(
        check.answer(C2, Found::Missing),
        Err(WalkError::Unasked { id: C2 })
    );
}

#[test]
fn a_check_past_its_limit_is_refused_as_too_large_at_every_point_and_holds_within_it() {
    let store = example();
    let whole = {
        let mut check = Check::new(NO_LIMIT);

        check.root(C, None).unwrap();
        assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
        check.bytes()
    };
    let mut refused = 0;

    for max_bytes in 0..=whole + 64 {
        let limits = Limits { max_bytes };
        let mut check = Check::new(limits);
        let got = (|| -> Result<Result<(), String>, WalkError> {
            check.root(C, None)?;

            loop {
                let ids = match check.step(1)? {
                    CheckStep::Look(ids) => ids.to_vec(),
                    CheckStep::Wait | CheckStep::Special(_) => {
                        panic!("no wait or special file is due")
                    }
                    CheckStep::Settled(verdict) => return Ok(verdict.map_err(|r| r.to_string())),
                };

                for id in ids {
                    check.answer(id, store.found(id))?;
                }
            }
        })();

        assert!(check.bytes() <= max_bytes, "{max_bytes}: {}", check.bytes());

        match got {
            Ok(verdict) => {
                assert_eq!(verdict, Ok(()), "{max_bytes}");
                assert_eq!(check.checked().unwrap(), [C, T, S, B2, B]);
            }
            Err(e) => {
                assert_eq!(e, WalkError::TooLarge { max: max_bytes });
                assert_eq!(check.step(1), Err(WalkError::Broken));
                refused += 1;
            }
        }
    }

    assert!(refused > 0 && refused <= whole, "{refused} of {whole}");
}

#[test]
fn a_refusal_says_what_git_says_for_each_kind_of_problem() {
    let refusals = [
        Refusal::Missing {
            id: B,
            named_as: Some(ObjectType::Blob),
        },
        Refusal::Missing {
            id: B,
            named_as: None,
        },
        Refusal::WrongType {
            id: B,
            is: ObjectType::Tag,
            named_as: ObjectType::Commit,
        },
        Refusal::Malformed {
            id: B,
            kind: ObjectType::Tree,
            error: FsckError::BadMode { offset: 0 },
        },
    ];

    assert_eq!(
        refusals.map(|r| r.to_string()),
        [
            format!("missing blob {B}"),
            format!("missing object {B}"),
            format!("{B} is a tag, not a commit"),
            format!("tree {B}: bad mode"),
        ]
    );
}

/// The `n`th id of a family `f`.
fn nth(f: u8, n: u32) -> ObjectId {
    let mut id = [f; 20];

    id[16..].copy_from_slice(&n.to_be_bytes());
    ObjectId(id)
}

/// A walk of every id answered at once from `store`, to the root's verdict in words.
fn at_once(check: &mut Check, store: &Store) -> Result<(), String> {
    loop {
        let ids = match check.step(400).unwrap() {
            CheckStep::Look(ids) => ids.to_vec(),
            CheckStep::Wait => panic!("a wait with every id answered"),
            CheckStep::Special(files) => {
                let files = files.to_vec();

                store.answer_specials(check, &files);
                continue;
            }
            CheckStep::Settled(verdict) => return verdict.map_err(|r| r.to_string()),
        };

        for id in ids {
            check.answer(id, store.found(id)).unwrap();
        }
    }
}

#[test]
fn a_tree_naming_one_subtree_twice_at_every_level_31_deep_is_31_trees_of_work() {
    // 2^30 paths. Per level d below the commit: the tree is popped twice (once handed out,
    // once passed over), answered, its two names read and settled, and listed through twice.
    let work = |depth: u32| {
        let mut store = Store::default();
        let mut below = X;

        store.blob(X, At::Pushed);

        for d in (0..=depth).rev() {
            let id = nth(0x33, d);
            let body = if d == depth {
                tree(&[("100644", "x", X)])
            } else {
                tree(&[("40000", "a", below), ("40000", "b", below)])
            };

            store.put(id, ObjectType::Tree, body, At::Pushed);
            below = id;
        }

        store.put(C, ObjectType::Commit, commit(below, &[]), At::Pushed);

        let mut check = Check::new(NO_LIMIT);

        check.root(C, Some(ObjectType::Commit)).unwrap();
        assert_eq!(at_once(&mut check, &store), Ok(()));
        assert_eq!(check.checked().unwrap().len() as u32, depth + 3);
        check.work()
    };

    // With d levels of two names: the root 1; popped 2d + 3; answered d + 3; names read
    // 2d + 2; settled: d + 2 objects and 2d + 2 names below the commit, and the d + 2 nodes
    // after it once more; listed 2d + 3. In all 11d + 18.
    assert_eq!(work(30), 11 * 30 + 18);
    assert_eq!(work(15), 11 * 15 + 18);
}

#[test]
fn a_thousand_roots_at_one_commit_cost_one_walk_and_two_each() {
    let store = example();
    let mut check = Check::new(NO_LIMIT);

    check.root(C, None).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));

    let one = check.work();

    for _ in 1..1000 {
        check.root(C, Some(ObjectType::Commit)).unwrap();
        assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
        assert_eq!(check.checked().unwrap(), []);
    }

    // Each root after the first: taken, and its node listed as reached.
    assert_eq!(check.work(), one + 999 * 2);
}

#[test]
fn a_thousand_refused_roots_on_one_tree_of_20000_entries_cost_one_walk_of_it() {
    // work.test.ts's: commits each of one tree of 20,000 entries naming one blob and of a
    // parent that is not there.
    let entries = 20_000u32;
    let names: Vec<String> = (0..entries).map(|i| format!("f{i:07}")).collect();
    let listed: Vec<(&str, &str, ObjectId)> =
        names.iter().map(|n| ("100644", n.as_str(), X)).collect();
    let mut store = Store::default();

    store
        .put(T, ObjectType::Tree, tree(&listed), At::Pushed)
        .blob(X, At::Pushed);

    let commits: Vec<ObjectId> = (0..1000).map(|i| nth(0xc1, i)).collect();

    for (i, &c) in commits.iter().enumerate() {
        let body =
            format!("tree {T}\nparent {P}\nauthor a <a> 1 +0000\ncommitter a <a> 1 +0000\n\n{i}\n");

        store.put(c, ObjectType::Commit, body.into_bytes(), At::Pushed);
    }

    let mut check = Check::new(NO_LIMIT);
    let verdicts: Vec<Result<(), String>> = commits
        .iter()
        .map(|&c| {
            check.root(c, Some(ObjectType::Commit)).unwrap();
            at_once(&mut check, &store)
        })
        .collect();

    assert!(
        verdicts
            .iter()
            .all(|v| *v == Err(format!("missing commit {P}")))
    );

    // The first: the root 1; popped 3 and the blob's 20,000 names; answered 4 (the commit,
    // the tree, the parent and the blob); names read 2 + 20,000; settled the commit and the
    // tree, their 20,002 names, and the 3 nodes after the commit once more. Each other: the
    // root, popped, answered, its 2 names read and settled, and it settled.
    let first = 1 + 20_003 + 4 + 20_002 + (2 + 20_002 + 3);

    assert_eq!(check.work(), first + 999 * 8);
}

const GOOD_MODULES: &[u8] = b"[submodule \"lib\"]\n\tpath = lib\n\turl = https://example.com/lib\n";
const BAD_MODULES: &[u8] = b"[submodule \"lib\"]\n\tpath = lib\n\turl = -x\n";

/// The design's example with a `.gitmodules`, G, of `modules` in the top tree.
fn with_modules(modules: &[u8]) -> Store {
    let mut store = example();

    store
        .put(
            T,
            ObjectType::Tree,
            tree(&[
                ("100644", ".gitmodules", G),
                ("100644", "a.txt", B),
                ("40000", "src", S),
            ]),
            At::Pushed,
        )
        .put(G, ObjectType::Blob, modules.to_vec(), At::Pushed);
    store
}

#[test]
fn a_special_file_is_handed_out_once_the_walk_is_over_and_its_new_verdict_kept() {
    let store = with_modules(GOOD_MODULES);
    let mut check = Check::new(NO_LIMIT);

    check.root(C, Some(ObjectType::Commit)).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 400);

    assert_eq!(
        asked,
        [
            Asked::Look(vec![C]),
            Asked::Look(vec![P, T]),
            Asked::Look(vec![S, B, G]),
            Asked::Look(vec![B2]),
            Asked::Wait,
            Asked::Special(vec![SpecialFile {
                id: G,
                kind: Special::Gitmodules,
            }]),
        ]
    );
    assert_eq!(verdict, Ok(()));
    assert_eq!(check.checked().unwrap(), [C, T, S, B2, B, G]);
    assert_eq!(*store.1.borrow(), BTreeMap::from([((G, true), None)]));
}

#[test]
fn a_special_file_git_refuses_refuses_its_tree_and_the_store_keeps_the_problem() {
    let store = with_modules(BAD_MODULES);

    assert_eq!(
        verdict(&store, C, Some(ObjectType::Commit)),
        format!("blob {G}: disallowed submodule url")
    );
    assert_eq!(
        *store.1.borrow(),
        BTreeMap::from([((G, true), Some("disallowed submodule url".to_owned()))])
    );
}

#[test]
fn a_verdict_the_store_kept_is_used_as_it_is_and_nothing_new_is_kept() {
    let store = with_modules(BAD_MODULES);

    // As the TypeScript kept it, with the url: the pusher is told that text.
    store.keep(G, Special::Gitmodules, Some("disallowed submodule url: -x"));
    assert_eq!(
        verdict(&store, C, Some(ObjectType::Commit)),
        format!("blob {G}: disallowed submodule url: -x")
    );

    // Kept as whole: whole, whatever the bytes say.
    let store = with_modules(BAD_MODULES);

    store.keep(G, Special::Gitmodules, None);
    assert_eq!(verdict(&store, C, Some(ObjectType::Commit)), "ok");

    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();
    check.step(400).unwrap();
    check.answer(T, store.found(T)).unwrap();
    check.step(400).unwrap();

    for id in [S, B, G] {
        check.answer(id, store.found(id)).unwrap();
    }

    check.step(400).unwrap();
    check.answer(B2, store.found(B2)).unwrap();
    assert!(matches!(check.step(400), Ok(CheckStep::Special(_))));
    assert_eq!(
        check.special(G, Special::Gitmodules, SpecialFound::Kept(None)),
        Ok(Keep::Nothing)
    );
}

#[test]
fn a_special_answer_says_what_to_keep_nothing_for_a_kept_verdict_and_the_bytes_verdict_for_bytes() {
    let good = with_modules(GOOD_MODULES);
    let bad = with_modules(BAD_MODULES);
    let answer = |store: &Store, found| at_specials(store).special(G, Special::Gitmodules, found);

    assert_eq!(
        [
            answer(&good, SpecialFound::Body(GOOD_MODULES)),
            answer(&bad, SpecialFound::Body(BAD_MODULES)),
            // A problem kept, and no problem kept: nothing new, though the bytes say otherwise.
            answer(
                &good,
                SpecialFound::Kept(Some("disallowed submodule url: -x"))
            ),
            answer(&bad, SpecialFound::Kept(None)),
        ],
        [
            Ok(Keep::NoProblem),
            Ok(Keep::Problem(FsckError::SubmoduleUrl { offset: 31 })),
            Ok(Keep::Nothing),
            Ok(Keep::Nothing),
        ]
    );
}

#[test]
fn a_kept_problem_written_back_as_the_check_says_stays_a_problem() {
    // The bug bedd3fc fixed, by another door: a driver that writes every row the check gives
    // must not overwrite a problem kept with no problem.
    let store = with_modules(GOOD_MODULES);

    store.keep(G, Special::Gitmodules, Some("disallowed submodule url: -x"));
    assert_eq!(
        verdict(&store, C, Some(ObjectType::Commit)),
        format!("blob {G}: disallowed submodule url: -x")
    );
    assert_eq!(
        *store.1.borrow(),
        BTreeMap::from([((G, true), Some("disallowed submodule url: -x".to_owned()))])
    );
    assert_eq!(
        verdict(&store, C, Some(ObjectType::Commit)),
        format!("blob {G}: disallowed submodule url: -x")
    );
}

#[test]
fn a_trees_special_file_problem_comes_before_the_problems_below_it() {
    let mut store = Store::default();

    // "!a" sorts before ".gitmodules": its missing blob is the first name with a problem, but
    // the tree's own special file comes first, as walkGraph sets it before it settles.
    store
        .put(
            T,
            ObjectType::Tree,
            tree(&[("100644", "!a", X), ("100644", ".gitmodules", G)]),
            At::Pushed,
        )
        .put(G, ObjectType::Blob, BAD_MODULES.to_vec(), At::Pushed);

    assert_eq!(
        verdict(&store, T, None),
        format!("blob {G}: disallowed submodule url")
    );

    // The tree's own check comes first of all: a .gitmodules that is a link is the tree's.
    let mut store = Store::default();

    store
        .put(
            T,
            ObjectType::Tree,
            tree(&[("120000", ".gitmodules", G)]),
            At::Pushed,
        )
        .put(G, ObjectType::Blob, BAD_MODULES.to_vec(), At::Pushed);
    assert_eq!(
        verdict(&store, T, None),
        format!("tree {T}: .gitmodules is a symbolic link")
    );
}

#[test]
fn one_blob_with_both_special_names_is_handed_out_once_for_each() {
    let mut store = Store::default();

    store
        .put(
            T,
            ObjectType::Tree,
            tree(&[
                ("100644", ".gitattributes", G),
                ("100644", ".gitmodules", G),
                ("40000", "d", S),
            ]),
            At::Pushed,
        )
        .put(
            S,
            ObjectType::Tree,
            tree(&[
                ("100644", ".GITMODULES", G),
                ("100644", ".gitattributes", B),
            ]),
            At::Pushed,
        )
        .put(G, ObjectType::Blob, GOOD_MODULES.to_vec(), At::Pushed)
        .put(B, ObjectType::Blob, b"*.c text\n".to_vec(), At::Out);

    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 400);
    let special = |id, kind| SpecialFile { id, kind };

    // Each blob once, with its names in the order first found; a blob out of quarantine too.
    assert_eq!(
        asked.last(),
        Some(&Asked::Special(vec![
            special(G, Special::Gitattributes),
            special(G, Special::Gitmodules),
            special(B, Special::Gitattributes),
        ]))
    );
    assert_eq!(verdict, Ok(()));
}

#[test]
fn a_special_file_that_is_missing_is_not_handed_out_and_one_of_another_type_is() {
    let mut store = Store::default();

    store.put(
        T,
        ObjectType::Tree,
        tree(&[("100644", ".gitmodules", G)]),
        At::Pushed,
    );

    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 400);

    assert_eq!(
        asked,
        [Asked::Look(vec![T]), Asked::Look(vec![G]), Asked::Wait]
    );
    assert_eq!(verdict, Err(format!("missing blob {G}")));
    assert!(store.1.borrow().is_empty());

    // A tree where a blob is named: its bytes are checked as the file, as the TypeScript reads
    // them, and its problem is the tree's, ahead of the wrong type.
    store.put(
        G,
        ObjectType::Tree,
        tree(&[("100644", "a", B)]),
        At::Quarantined,
    );
    assert_eq!(
        self::verdict(&store, T, None),
        format!("blob {G}: NUL in .gitmodules")
    );
}

#[test]
fn a_gitattributes_git_cannot_parse_refuses_its_tree() {
    let mut store = Store::default();
    let long = [b"a".repeat(2048), b" text\n".to_vec()].concat();

    store
        .put(
            T,
            ObjectType::Tree,
            tree(&[("100644", ".gitattributes", G)]),
            At::Pushed,
        )
        .put(G, ObjectType::Blob, long, At::Pushed);
    assert_eq!(
        verdict(&store, T, None),
        format!("blob {G}: .gitattributes has too long lines to parse")
    );
}

/// A check of `store`'s tree T, driven to the step that hands out its special files.
fn at_specials(store: &Store) -> Check {
    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();

    loop {
        let ids = match check.step(400).unwrap() {
            CheckStep::Look(ids) => ids.to_vec(),
            CheckStep::Special(_) => return check,
            CheckStep::Wait | CheckStep::Settled(_) => panic!("no special file handed out"),
        };

        for id in ids {
            check.answer(id, store.found(id)).unwrap();
        }
    }
}

#[test]
fn special_answers_not_asked_for_or_given_twice_are_refused_and_steps_wait_for_all() {
    let store = with_modules(GOOD_MODULES);
    let whole = |check: &mut Check, kind| check.special(G, kind, SpecialFound::Kept(None));
    let unasked = Err(WalkError::Unasked { id: G });

    // Before the walk is over.
    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();
    check.step(400).unwrap();
    assert_eq!(whole(&mut check, Special::Gitmodules), unasked);
    assert_eq!(check.step(400), Err(WalkError::Broken));

    // Steps wait for every answer; then the verdict.
    let mut check = at_specials(&store);

    assert_eq!(check.step(400), Ok(CheckStep::Wait));
    assert_eq!(whole(&mut check, Special::Gitmodules), Ok(Keep::Nothing));
    assert_eq!(check.step(400), Ok(CheckStep::Settled(Ok(()))));
    // Twice, and for a name it was not handed out as.
    assert_eq!(whole(&mut check, Special::Gitmodules), unasked);
    assert_eq!(
        whole(&mut at_specials(&store), Special::Gitattributes),
        unasked
    );
    assert_eq!(
        at_specials(&store).special(B, Special::Gitmodules, SpecialFound::Kept(None)),
        Err(WalkError::Unasked { id: B })
    );
}

#[test]
fn a_refusal_for_a_special_file_says_blob_and_the_problem_found_or_kept() {
    let found = Refusal::Special {
        blob: G,
        kind: Special::Gitmodules,
        problem: Problem::Found(FsckError::GitmodulesBom),
    };
    let kept = Refusal::Special {
        blob: G,
        kind: Special::Gitattributes,
        problem: Problem::Kept("anything the store kept"),
    };

    assert_eq!(
        [found.to_string(), kept.to_string()],
        [
            format!("blob {G}: .gitmodules starts with a BOM"),
            format!("blob {G}: anything the store kept"),
        ]
    );
}

#[test]
fn an_object_found_below_itself_fails_the_walk_as_the_inputs_fault() {
    // Ids that are not hashes: T names S, which names T; C is its own parent.
    let mut store = Store::default();

    store
        .put(T, ObjectType::Tree, tree(&[("40000", "s", S)]), At::Pushed)
        .put(S, ObjectType::Tree, tree(&[("40000", "t", T)]), At::Pushed)
        .put(C, ObjectType::Commit, commit(T, &[C]), At::Pushed);

    let mut check = Check::new(NO_LIMIT);

    check.root(C, Some(ObjectType::Commit)).unwrap();

    for _ in 0..3 {
        let CheckStep::Look(ids) = check.step(400).unwrap() else {
            panic!("no ids handed out")
        };

        let ids = ids.to_vec();

        for id in ids {
            check.answer(id, store.found(id)).unwrap();
        }
    }

    let error = check.step(400).unwrap_err();

    // Settled from C: T, then S, below which T is found again.
    assert_eq!(error, WalkError::Cycle { id: T });
    assert_eq!(
        (
            error.code(),
            CodedError::blame(&error),
            CodedError::is_limit(&error)
        ),
        ("walk.cycle", grove_format::Blame::Input, false)
    );
    assert_eq!(
        error.to_string(),
        format!("{T} is below itself: the graph cannot be judged")
    );
    assert_eq!(check.step(400), Err(WalkError::Broken));
    assert_eq!(check.checked(), Err(WalkError::Broken));
}

/// The cycle a reviewer made: commit A names B, then the missing X; B names A. Both of tree T,
/// an empty tree.
fn crafted_cycle() -> Store {
    let (a, b) = (C, C2);
    let mut store = Store::default();

    store
        .put(a, ObjectType::Commit, commit(T, &[b, X]), At::Pushed)
        .put(b, ObjectType::Commit, commit(T, &[a]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[]), At::Pushed);
    store
}

/// What each of `order`'s roots gets on one check, in turn: its verdict in words, or the error
/// that ended the walk.
fn in_turn(store: &Store, order: &[ObjectId]) -> Vec<Result<String, WalkError>> {
    let mut check = Check::new(NO_LIMIT);
    let mut said = Vec::new();

    for &root in order {
        if let Err(e) = check.root(root, Some(ObjectType::Commit)) {
            said.push(Err(e));
            continue;
        }

        let verdict = loop {
            match check.step(400) {
                Ok(CheckStep::Look(ids)) => {
                    let ids = ids.to_vec();

                    for id in ids {
                        check.answer(id, store.found(id)).unwrap();
                    }
                }
                Ok(CheckStep::Settled(v)) => {
                    break Ok(v.err().map_or("ok".to_owned(), |r| r.to_string()));
                }
                Ok(CheckStep::Wait | CheckStep::Special(_)) => panic!("nothing held back"),
                Err(e) => break Err(e),
            }
        };

        said.push(verdict);
    }

    said
}

#[test]
fn a_crafted_cycle_beside_a_missing_object_fails_the_walk_whichever_root_comes_first() {
    let store = crafted_cycle();

    // Before, root A was refused for X and B then settled ok, though B reaches A and A reaches
    // the missing X. Now the walk fails, and every later root is refused as broken.
    assert_eq!(
        in_turn(&store, &[C, C2]),
        [Err(WalkError::Cycle { id: C }), Err(WalkError::Broken)]
    );
    assert_eq!(
        in_turn(&store, &[C2, C]),
        [Err(WalkError::Cycle { id: C2 }), Err(WalkError::Broken)]
    );
}

#[test]
fn objects_reached_again_through_a_second_parent_before_they_settle_are_no_cycle() {
    // Ids that are hashes, so no object is below itself. A history of five commits, each a
    // merge of the one before and of a side commit on the one before that; every commit's tree
    // shares a subtree with the trees before it, at another depth, and half the objects are
    // stored in quarantine, answered only when the walk waits: so objects are met again through
    // a second parent while the walk is still handing out the levels below them.
    let hash = grove_format::object::hash;
    let mut store = Store::default();
    let blob = hash(ObjectType::Blob, b"x\n");
    let shared = tree(&[("100644", "f", blob)]);
    let shared_id = hash(ObjectType::Tree, &shared);
    let mut parents: Vec<ObjectId> = Vec::new();
    let mut deeper = shared_id;
    let mut tips = Vec::new();

    store.blob(blob, At::Quarantined);
    store.put(shared_id, ObjectType::Tree, shared, At::Quarantined);

    for n in 0..5u8 {
        let wrap = tree(&[("40000", "d", deeper), ("40000", "s", shared_id)]);
        let wrap_id = hash(ObjectType::Tree, &wrap);
        let at = if n % 2 == 0 {
            At::Pushed
        } else {
            At::Quarantined
        };
        let body = commit(wrap_id, &parents);
        let id = hash(ObjectType::Commit, &body);

        store.put(wrap_id, ObjectType::Tree, wrap, at);
        store.put(id, ObjectType::Commit, body, at);
        deeper = wrap_id;
        parents = [Some(id), parents.first().copied()]
            .into_iter()
            .flatten()
            .collect();
        tips.push(id);
    }

    for max_ids in [1, 400] {
        let mut check = Check::new(NO_LIMIT);

        for &tip in tips.iter().rev() {
            check.root(tip, Some(ObjectType::Commit)).unwrap();
            assert_eq!(drive(&mut check, &store, max_ids).1, Ok(()), "{max_ids}");
        }

        let mut check = Check::new(NO_LIMIT);

        for &tip in &tips {
            check.root(tip, Some(ObjectType::Commit)).unwrap();
            assert_eq!(drive(&mut check, &store, max_ids).1, Ok(()), "{max_ids}");
        }
    }
}

/// An id for the `n`th object of `kind`, its first bytes spread as SHA-1s are.
fn spread_id(kind: u8, n: u32) -> ObjectId {
    let mut id = [0; 20];

    id[..8].copy_from_slice(
        &u64::from(n)
            .wrapping_mul(0x9e37_79b9_7f4a_7c15)
            .to_be_bytes(),
    );
    id[8] = kind;
    id[9..13].copy_from_slice(&n.to_be_bytes());
    ObjectId(id)
}

/// Whether a push of 100,001 objects and 1,001,000 names settles under `max_bytes`: a root
/// tree of 1,000 trees, each naming 1,000 of 99,000 blobs, every tree the push's own and every
/// blob stored.
fn wide_push_settles(max_bytes: usize) -> bool {
    let names: Vec<String> = (0..1000).map(|n| format!("f{n:04}")).collect();
    let mut store = Store::default();
    let root = spread_id(0, 0);
    let mut subtrees = Vec::new();

    for i in 0..1000u32 {
        let blobs: Vec<ObjectId> = (0..1000u32)
            .map(|j| spread_id(2, (i * 99 + j * 7) % 99_000))
            .collect();
        let entries: Vec<(&str, &str, ObjectId)> = names
            .iter()
            .zip(&blobs)
            .map(|(name, &id)| ("100644", name.as_str(), id))
            .collect();

        for &b in &blobs {
            store.blob(b, At::Quarantined);
        }

        store.put(
            spread_id(1, i),
            ObjectType::Tree,
            tree(&entries),
            At::Pushed,
        );
        subtrees.push((names[i as usize].as_str(), spread_id(1, i)));
    }

    let entries: Vec<(&str, &str, ObjectId)> = subtrees
        .iter()
        .map(|&(name, id)| ("40000", name, id))
        .collect();

    store.put(root, ObjectType::Tree, tree(&entries), At::Pushed);

    let mut check = Check::new(Limits { max_bytes });
    let mut held = Vec::new();

    check.root(root, None).unwrap();

    loop {
        match check.step(400) {
            Ok(CheckStep::Look(ids)) => {
                let ids = ids.to_vec();

                for id in ids {
                    if store.pushed(id) {
                        if check.answer(id, store.found(id)).is_err() {
                            return false;
                        }
                    } else {
                        held.push(id);
                    }
                }
            }
            Ok(CheckStep::Wait) => {
                for id in std::mem::take(&mut held) {
                    if check.answer(id, store.found(id)).is_err() {
                        return false;
                    }
                }
            }
            Ok(CheckStep::Settled(verdict)) => return verdict.is_ok(),
            Ok(CheckStep::Special(_)) => panic!("no special files here"),
            Err(WalkError::TooLarge { .. }) => return false,
            Err(e) => panic!("{e}"),
        }
    }
}

#[test]
fn a_push_of_100001_objects_and_1001000_names_settles_within_15_6_mib_and_not_15_5() {
    // The figure the module doc gives (16,321,792 bytes measured, 2026-11-20): 15.6 and 15.5 MiB.
    assert_eq!(
        [wide_push_settles(16_357_786), wide_push_settles(16_252_928)],
        [true, false]
    );
}

#[test]
fn a_check_says_the_special_files_its_step_handed_out_until_each_is_answered() {
    let store = with_modules(GOOD_MODULES);
    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();
    assert_eq!(check.special_files(), Ok(&[][..]));

    let mut check = at_specials(&store);
    let files = [SpecialFile {
        id: G,
        kind: Special::Gitmodules,
    }];

    assert_eq!(check.special_files(), Ok(&files[..]));
    // A step that waits for them says them still.
    assert_eq!(check.step(400), Ok(CheckStep::Wait));
    assert_eq!(check.special_files(), Ok(&files[..]));
    check
        .special(G, Special::Gitmodules, SpecialFound::Kept(None))
        .unwrap();
    assert_eq!(check.step(400), Ok(CheckStep::Settled(Ok(()))));
    assert_eq!(check.special_files(), Ok(&[][..]));

    check.answer(G, Found::Missing).unwrap_err();
    assert_eq!(check.special_files(), Err(WalkError::Broken));
}

#[test]
fn a_checks_verdict_is_said_once_settled_and_not_before() {
    let mut check = Check::new(NO_LIMIT);

    assert_eq!(check.verdict(), Err(WalkError::Unsettled));
    check.root(C, Some(ObjectType::Commit)).unwrap();
    assert_eq!(check.verdict(), Err(WalkError::Unsettled));
    check.step(400).unwrap();
    check.answer(C, Found::Missing).unwrap();
    assert_eq!(
        check.step(400),
        Ok(CheckStep::Settled(Err(Refusal::Missing {
            id: C,
            named_as: Some(ObjectType::Commit)
        })))
    );
    assert_eq!(
        check.verdict(),
        Ok(Err(Refusal::Missing {
            id: C,
            named_as: Some(ObjectType::Commit)
        }))
    );
    // Asking is no work, and changes nothing.
    let work = check.work();

    assert_eq!(check.verdict().map(|v| v.is_err()), Ok(true));
    assert_eq!(check.work(), work);
    // An answer not asked for breaks it.
    check.answer(C, Found::Missing).unwrap_err();
    assert_eq!(check.verdict(), Err(WalkError::Broken));
}

#[test]
fn a_special_file_too_large_to_read_is_taken_by_its_length_and_any_other_is_left_for_its_bytes() {
    let store = with_modules(GOOD_MODULES);
    let mut check = at_specials(&store);

    // A .gitmodules of 1 MiB is read; its bytes are asked for.
    assert_eq!(
        check.special_by_len(G, Special::Gitmodules, 1 << 20),
        Ok(None)
    );
    assert_eq!(check.step(400), Ok(CheckStep::Wait));
    // One a byte over is refused by its length, as its bytes would be.
    assert_eq!(
        check.special_by_len(G, Special::Gitmodules, (1 << 20) + 1),
        Ok(Some(Keep::Problem(FsckError::GitmodulesTooLarge)))
    );
    assert_eq!(
        check.step(400).map(|s| match s {
            CheckStep::Settled(v) => v.map_err(|r| r.to_string()),
            other @ (CheckStep::Look(_) | CheckStep::Wait | CheckStep::Special(_)) => {
                panic!("{other:?}")
            }
        }),
        Ok(Err(format!("blob {G}: .gitmodules over 1 MiB")))
    );

    // As any answer: once only, and only for what was handed out.
    let mut check = at_specials(&store);

    assert_eq!(
        check.special_by_len(B, Special::Gitmodules, u64::MAX),
        Err(WalkError::Unasked { id: B })
    );
    assert_eq!(check.step(400), Err(WalkError::Broken));
}
