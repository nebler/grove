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

fn raw_tree(entries: &[(&str, &str, ObjectId)]) -> Vec<u8> {
    let mut body = Vec::new();

    for (mode, name, id) in entries {
        body.extend_from_slice(format!("{mode} {name}\0").as_bytes());
        body.extend_from_slice(&id.0);
    }

    body
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum At {
    Pushed,
    Quarantined,
    Out,
}

struct Object {
    kind: ObjectType,
    body: Vec<u8>,
    at: At,
}

#[derive(Default)]
struct Store(
    BTreeMap<ObjectId, Object>,
    RefCell<BTreeMap<(ObjectId, bool), Option<String>>>,
);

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

#[derive(Debug, Clone, PartialEq, Eq)]
enum Asked {
    Look(Vec<ObjectId>),
    Wait,
    Special(Vec<SpecialFile>),
}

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

fn verdict(store: &Store, root: ObjectId, must_be: Option<ObjectType>) -> String {
    let mut check = Check::new(NO_LIMIT);

    check.root(root, must_be).unwrap();

    drive(&mut check, store, 400)
        .1
        .err()
        .unwrap_or_else(|| "ok".to_owned())
}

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
fn a_whole_push_asks_for_the_last_named_object_first() {
    let store = example();
    let mut check = Check::new(NO_LIMIT);

    check.root(C, Some(ObjectType::Commit)).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 400);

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
fn with_one_id_a_step_the_walk_reads_cached_objects_depth_first() {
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
    check.answer(T, store.found(T)).unwrap();
    check.answer(P2, store.found(P2)).unwrap();
    assert_eq!(check.step(400).unwrap(), CheckStep::Wait);
    check.answer(P, store.found(P)).unwrap();
    assert_eq!(check.step(400).unwrap(), CheckStep::Settled(Ok(())));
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

    check.root(X, Some(ObjectType::Commit)).unwrap();
    assert_eq!(
        drive(&mut check, &store, 400).1,
        Err(format!("missing commit {X}"))
    );
    assert_eq!(check.checked(), Err(WalkError::Unsettled));
    assert_eq!(check.reached(&C), Err(WalkError::Unsettled));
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

fn nth(f: u8, n: u32) -> ObjectId {
    let mut id = [f; 20];

    id[16..].copy_from_slice(&n.to_be_bytes());
    ObjectId(id)
}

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

    assert_eq!(check.work(), one + 999 * 2);
}

#[test]
fn a_thousand_refused_roots_on_one_tree_of_20000_entries_cost_one_walk_of_it() {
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

    let first = 1 + 20_003 + 4 + 20_002 + (2 + 20_002 + 3);

    assert_eq!(check.work(), first + 999 * 8);
}

const GOOD_MODULES: &[u8] = b"[submodule \"lib\"]\n\tpath = lib\n\turl = https://example.com/lib\n";
const BAD_MODULES: &[u8] = b"[submodule \"lib\"]\n\tpath = lib\n\turl = -x\n";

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

    store.keep(G, Special::Gitmodules, Some("disallowed submodule url: -x"));
    assert_eq!(
        verdict(&store, C, Some(ObjectType::Commit)),
        format!("blob {G}: disallowed submodule url: -x")
    );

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
fn a_special_file_is_handed_out_only_when_it_is_a_blob() {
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

    store.put(
        G,
        ObjectType::Tree,
        tree(&[("100644", "a", B)]),
        At::Quarantined,
    );
    let mut check = Check::new(NO_LIMIT);
    check.root(T, None).unwrap();
    let (asked, verdict) = drive(&mut check, &store, 400);

    assert_eq!(
        asked,
        [
            Asked::Look(vec![T]),
            Asked::Look(vec![G]),
            Asked::Wait,
            Asked::Look(vec![B]),
            Asked::Wait
        ]
    );
    assert_eq!(verdict, Err(format!("{G} is a tree, not a blob")));
    assert!(store.1.borrow().is_empty());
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

    let mut check = Check::new(NO_LIMIT);

    check.root(T, None).unwrap();
    check.step(400).unwrap();
    assert_eq!(whole(&mut check, Special::Gitmodules), unasked);
    assert_eq!(check.step(400), Err(WalkError::Broken));

    let mut check = at_specials(&store);

    assert_eq!(check.step(400), Ok(CheckStep::Wait));
    assert_eq!(whole(&mut check, Special::Gitmodules), Ok(Keep::Nothing));
    assert_eq!(check.step(400), Ok(CheckStep::Settled(Ok(()))));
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

fn crafted_cycle() -> Store {
    let (a, b) = (C, C2);
    let mut store = Store::default();

    store
        .put(a, ObjectType::Commit, commit(T, &[b, X]), At::Pushed)
        .put(b, ObjectType::Commit, commit(T, &[a]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[]), At::Pushed);
    store
}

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
    let work = check.work();

    assert_eq!(check.verdict().map(|v| v.is_err()), Ok(true));
    assert_eq!(check.work(), work);
    check.answer(C, Found::Missing).unwrap_err();
    assert_eq!(check.verdict(), Err(WalkError::Broken));
}

fn offered(store: &Store, limits: Limits) -> Result<Check, WalkError> {
    let mut check = Check::new(limits);

    for (&id, o) in &store.0 {
        let read = match (o.at, o.kind) {
            (At::Pushed, ObjectType::Commit) => Read::Commit,
            (At::Pushed, ObjectType::Tree) => Read::Tree,
            (At::Pushed, ObjectType::Tag) => Read::Tag,
            (At::Pushed, ObjectType::Blob) | (At::Quarantined | At::Out, _) => continue,
        };

        check.offer(id, read, &o.body)?;
    }

    Ok(check)
}

#[test]
fn a_push_offered_before_its_root_is_asked_only_for_what_was_not_offered_and_checks_the_same() {
    let store = example();
    let mut check = offered(&store, NO_LIMIT).unwrap();

    check.root(C, Some(ObjectType::Commit)).unwrap();

    let (asked, verdict) = drive(&mut check, &store, 400);

    assert_eq!(asked, [Asked::Look(vec![P, B2, B]), Asked::Wait]);
    assert_eq!(verdict, Ok(()));
    assert_eq!(check.checked().unwrap(), [C, T, S, B2, B]);
    assert_eq!(
        check
            .parents(0, 10)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap(),
        [(C, P)]
    );
    assert_eq!(
        [C, P, T, S, B, B2, T2, P2].map(|id| check.reached(&id).unwrap()),
        [true, true, true, true, true, true, false, false]
    );
}

#[test]
fn an_offered_trees_special_file_is_handed_out_when_a_root_reaches_the_tree_and_not_before() {
    let mut store = Store::default();

    store
        .put(C, ObjectType::Commit, commit(T, &[]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[("100644", "a", B)]), At::Pushed)
        .put(C2, ObjectType::Commit, commit(T2, &[]), At::Pushed)
        .put(
            T2,
            ObjectType::Tree,
            tree(&[
                ("100644", ".gitattributes", B2),
                ("100644", ".gitmodules", G),
            ]),
            At::Pushed,
        )
        .blob(B, At::Pushed)
        .put(B2, ObjectType::Blob, b"*.c text\n".to_vec(), At::Pushed)
        .put(G, ObjectType::Blob, BAD_MODULES.to_vec(), At::Pushed);

    let mut check = offered(&store, NO_LIMIT).unwrap();

    check.root(C, None).unwrap();
    assert_eq!(
        drive(&mut check, &store, 400),
        (vec![Asked::Look(vec![B])], Ok(()))
    );
    check.root(C2, None).unwrap();
    assert_eq!(
        drive(&mut check, &store, 400),
        (
            vec![
                Asked::Look(vec![G, B2]),
                Asked::Special(vec![
                    SpecialFile {
                        id: B2,
                        kind: Special::Gitattributes,
                    },
                    SpecialFile {
                        id: G,
                        kind: Special::Gitmodules,
                    },
                ]),
            ],
            Err(format!("blob {G}: disallowed submodule url"))
        )
    );
}

#[test]
fn an_offered_object_refuses_a_root_only_if_the_root_reaches_it_in_the_words_of_one_asked_for() {
    let unsorted = raw_tree(&[("100644", "b", B), ("100644", "a", B)]);
    let mut store = Store::default();

    store
        .put(C, ObjectType::Commit, commit(T, &[]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[("100644", "a", B)]), At::Pushed)
        .put(C2, ObjectType::Commit, commit(T2, &[C]), At::Pushed)
        .put(T2, ObjectType::Tree, unsorted, At::Pushed)
        .put(X, ObjectType::Tag, tag(T, "commit"), At::Pushed)
        .put(S, ObjectType::Commit, commit(T, &[P]), At::Pushed)
        .blob(B, At::Pushed);

    let mut check = offered(&store, NO_LIMIT).unwrap();

    assert_eq!(
        roots(
            &mut check,
            &store,
            &[(C2, None), (X, None), (S, None), (C, None), (C2, None)]
        ),
        [
            Err(format!("tree {T2}: entries not sorted")),
            Err(format!("{T} is a tree, not a commit")),
            Err(format!("missing commit {P}")),
            Ok(vec![C, T, B]),
            Err(format!("tree {T2}: entries not sorted")),
        ]
    );
}

#[test]
fn an_object_offered_twice_keeps_its_first_body_and_one_offered_after_a_root_breaks_the_check() {
    let store = example();
    let mut check = offered(&store, NO_LIMIT).unwrap();

    check.offer(T, Read::Tree, &tree(&[])).unwrap();
    check.offer(C, Read::Commit, &commit(T2, &[])).unwrap();
    check.root(C, None).unwrap();
    assert_eq!(
        check.offer(S, Read::Tree, &tree(&[])),
        Err(WalkError::LateOffer)
    );
    assert_eq!(check.step(1), Err(WalkError::Broken));

    let mut check = offered(&store, NO_LIMIT).unwrap();

    check.root(C, None).unwrap();
    assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
    assert_eq!(check.checked().unwrap(), [C, T, S, B2, B]);
    assert_eq!(
        check.offer(S, Read::Tree, &tree(&[])),
        Err(WalkError::LateOffer)
    );
    assert_eq!(check.root(C, None), Err(WalkError::Broken));
}

#[test]
fn offers_past_the_checks_limit_are_refused_as_too_large_at_every_point_and_hold_within_it() {
    let store = example();
    let whole = {
        let mut check = offered(&store, NO_LIMIT).unwrap();

        check.root(C, None).unwrap();
        assert_eq!(drive(&mut check, &store, 400).1, Ok(()));
        check.bytes()
    };
    let mut refused = 0;

    for max_bytes in 0..=whole + 64 {
        let limits = Limits { max_bytes };
        let mut held = 0;
        let got = offered(&store, limits).and_then(|mut check| {
            let walked = (|| {
                check.root(C, None)?;

                loop {
                    let ids = match check.step(1)? {
                        CheckStep::Look(ids) => ids.to_vec(),
                        CheckStep::Wait | CheckStep::Special(_) => {
                            panic!("no wait or special file is due")
                        }
                        CheckStep::Settled(verdict) => {
                            return Ok(verdict.map_err(|r| r.to_string()));
                        }
                    };

                    for id in ids {
                        check.answer(id, store.found(id))?;
                    }
                }
            })();

            held = check.bytes();
            walked.map(|verdict| (verdict, check.checked().unwrap().to_vec()))
        });

        assert!(held <= max_bytes, "{max_bytes}: {held}");

        match got {
            Ok(settled) => assert_eq!(settled, (Ok(()), vec![C, T, S, B2, B]), "{max_bytes}"),
            Err(e) => {
                assert_eq!(e, WalkError::TooLarge { max: max_bytes });
                refused += 1;
            }
        }
    }

    assert!(refused > 0 && refused <= whole, "{refused} of {whole}");
}

#[test]
fn an_offered_object_below_itself_fails_the_walk_as_one_asked_for_does() {
    let mut store = Store::default();

    store
        .put(C, ObjectType::Commit, commit(T, &[C2]), At::Pushed)
        .put(C2, ObjectType::Commit, commit(T, &[C]), At::Pushed)
        .put(T, ObjectType::Tree, tree(&[]), At::Pushed);

    let mut check = offered(&store, NO_LIMIT).unwrap();

    check.root(C, None).unwrap();
    assert_eq!(check.step(400), Err(WalkError::Cycle { id: C }));
    assert_eq!(check.step(400), Err(WalkError::Broken));
}
