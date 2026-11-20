//! `walk::Select` over histories built by hand, answered as `packages/store/src/db.ts`
//! answers select.ts: what it asks, in what order, what it sends and what it finds the client
//! has, and every refusal. Repositories real git made, with git as the judge, are in
//! `walk_select_git.rs`; the plan of the pack is in `walk_plan.rs`.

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

use common::select::{Asked, NO_LIMIT, Store};
use grove_format::CodedError;
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Found, Limits, Page, Read, Select, SelectStep, WalkError};
use std::collections::BTreeSet;

const DIR: &str = "40000";
const FILE: &str = "100644";

/// `main` is C3, C2, C1 (times 3, 2, 1); trees T3, T2, T1 each hold blob A as `a` and their
/// own blob as `b`.
struct Line {
    store: Store,
    c: [ObjectId; 3],
    t: [ObjectId; 3],
    a: ObjectId,
    b: [ObjectId; 3],
}

fn line() -> Line {
    let mut store = Store::default();
    let a = store.blob("a");
    let b = ["b1", "b2", "b3"].map(|d| store.blob(d));
    let t = b.map(|b| store.tree(&[(FILE, "a", a), (FILE, "b", b)]));
    let c1 = store.commit(t[0], &[], 1);
    let c2 = store.commit(t[1], &[c1], 2);
    let c3 = store.commit(t[2], &[c2], 3);

    Line {
        store,
        c: [c1, c2, c3],
        t,
        a,
        b,
    }
}

fn set(ids: &[ObjectId]) -> BTreeSet<ObjectId> {
    ids.iter().copied().collect()
}

#[test]
fn an_incremental_fetch_asks_what_select_ts_asks_and_sends_what_the_client_lacks() {
    let l = line();
    let s = l.store.select(&[l.c[2]], &[l.c[0]], false).unwrap();

    assert_eq!(
        s.asked,
        [
            Asked::Look(vec![l.c[0], l.c[2]]),
            Asked::Look(vec![l.c[1]]),
            Asked::Trees(vec![l.t[0]]),
            Asked::Trees(vec![l.t[2], l.t[1]]),
        ]
    );
    assert_eq!(s.selected, [l.c[2], l.c[1], l.t[2], l.t[1], l.b[2], l.b[1]]);
    assert_eq!(s.known, set(&[l.t[0], l.a, l.b[0]]));
}

#[test]
fn a_clone_with_include_tag_expands_once_and_sends_the_tags_whose_chains_end_at_what_is_sent() {
    let mut store = Store::default();
    let s = store.blob("s");
    let sub = store.tree(&[(FILE, "s", s)]);
    let b1 = store.blob("one");
    let b2 = store.blob("two");
    let t1 = store.tree(&[(DIR, "d", sub), (FILE, "one", b1)]);
    let t2 = store.tree(&[(DIR, "d", sub), (FILE, "two", b2)]);
    let c1 = store.commit(t1, &[], 1);
    let c2 = store.commit(t2, &[c1], 2);
    let g1 = store.tag(c1, ObjectType::Commit, "v1");
    let g2 = store.tag(g1, ObjectType::Tag, "w");
    let x = store.blob("x");
    let gx = store.tag(x, ObjectType::Blob, "x");

    store.tag_refs = vec![g1, g2, gx];

    let selected = store.select(&[c2], &[], true).unwrap();

    assert_eq!(
        selected.asked,
        [
            Asked::Expand(vec![c2]),
            Asked::Look(vec![c2, c1]),
            Asked::Trees(vec![t2, t1]),
            Asked::Trees(vec![sub]),
            Asked::TagRefs,
            Asked::Tags(vec![g1, g2, gx]),
            Asked::Tags(vec![c1, x]),
        ]
    );
    assert_eq!(selected.selected, [c2, c1, t2, t1, sub, b2, b1, s, g1, g2]);
    assert_eq!(selected.known, BTreeSet::new());
}

#[test]
fn a_step_hands_out_at_most_max_ids_and_the_next_waits_for_the_answers() {
    let l = line();
    let mut select = Select::new(&[l.c[2]], &[l.c[0]], false, NO_LIMIT).unwrap();

    assert_eq!(select.step(1).unwrap(), SelectStep::Look(&[l.c[0]]));
    assert_eq!(select.step(1).unwrap(), SelectStep::Look(&[l.c[2]]));
    assert_eq!(select.step(1).unwrap(), SelectStep::Wait);

    let (_, c1) = &l.store.objects[&l.c[0]];

    select
        .answer(l.c[0], Found::Body(Read::Commit, c1))
        .unwrap();

    assert_eq!(select.step(1).unwrap(), SelectStep::Wait);
}

#[test]
fn answers_in_any_order_make_the_same_selection() {
    let l = line();
    let mut select = Select::new(&[l.c[2]], &[l.c[0]], false, NO_LIMIT).unwrap();
    let mut out: Vec<(Asked, ObjectId)> = Vec::new();

    // Nothing is answered until the selection waits; then the last handed out first.
    loop {
        let ask = match select.step(1).unwrap() {
            SelectStep::Done => break,
            SelectStep::Wait => {
                while let Some((ask, id)) = out.pop() {
                    select.answer(id, l.store.found(&ask, &id)).unwrap();
                }

                continue;
            }
            SelectStep::Look(ids) => Asked::Look(ids.to_vec()),
            SelectStep::Trees(ids) => Asked::Trees(ids.to_vec()),
            step @ (SelectStep::Expand(_)
            | SelectStep::Commits(_)
            | SelectStep::TagRefs
            | SelectStep::Tags(_)) => panic!("{step:?}"),
        };

        out.extend(ask.ids().iter().map(|id| (ask.clone(), *id)));
    }

    assert_eq!(
        set(select.selected().unwrap()),
        set(&[l.c[2], l.c[1], l.t[2], l.t[1], l.b[2], l.b[1]])
    );
}

/// The wants are W, Y, Z (times 100 each, W the newest: its parent Y, then Z); the client's
/// common commit H reaches Y through G1, G2 and G3, all of time `client`.
fn behind(client: u64) -> (Store, [ObjectId; 3], ObjectId) {
    let mut store = Store::default();
    let blobs = ["z", "y", "w", "h", "g1", "g2", "g3"].map(|d| store.blob(d));
    let trees = blobs.map(|b| store.tree(&[(FILE, "f", b)]));
    let z = store.commit(trees[0], &[], 100);
    let y = store.commit(trees[1], &[z], 100);
    let w = store.commit(trees[2], &[y], 100);
    let g3 = store.commit(trees[6], &[y], client);
    let g2 = store.commit(trees[5], &[g3], client);
    let g1 = store.commit(trees[4], &[g2], client);
    let h = store.commit(trees[3], &[g1], client);

    (store, [w, y, z], h)
}

/// The commits of `selected`, in order.
fn commits(store: &Store, selected: &[ObjectId]) -> Vec<ObjectId> {
    selected
        .iter()
        .copied()
        .filter(|id| store.objects[id].0 == ObjectType::Commit)
        .collect()
}

/// The tree of the commit `commit` of `behind`, and the one blob in it.
fn tree_and_blob(store: &Store, commit: ObjectId) -> (ObjectId, ObjectId) {
    let tree = ObjectId::from_hex(&store.objects[&commit].1[5..45]).unwrap();
    let at = b"100644 f\0".len();
    let blob = ObjectId(store.objects[&tree].1[at..at + 20].try_into().unwrap());

    (tree, blob)
}

#[test]
fn honest_times_let_the_clients_walk_reach_what_the_wants_met_and_it_is_not_sent() {
    let (store, [w, y, _], h) = behind(200);
    let s = store.select(&[w], &[h], false).unwrap();
    let (tw, bw) = tree_and_blob(&store, w);
    let (ty, by) = tree_and_blob(&store, y);

    assert_eq!(s.selected, [w, tw, bw]);
    assert_eq!(s.known, set(&[ty, by]));
}

#[test]
fn times_that_lie_stop_the_clients_walk_early_and_send_more_never_less() {
    let (store, [w, y, z], h) = behind(1);
    let s = store.select(&[w], &[h], false).unwrap();
    let [(tw, bw), (ty, by), (tz, bz)] = [w, y, z].map(|c| tree_and_blob(&store, c));

    assert_eq!(s.selected, [w, y, z, tw, ty, tz, bw, by, bz]);
    assert_eq!(s.known, BTreeSet::new());
    assert_eq!(commits(&store, &s.selected), [w, y, z]);
}

#[test]
fn a_wanted_tag_of_a_tree_and_of_a_blob_sends_them_and_a_tag_of_a_tag_its_whole_chain() {
    let mut store = Store::default();
    let f = store.blob("f");
    let t = store.tree(&[(FILE, "f", f)]);
    let tt = store.tag(t, ObjectType::Tree, "tree");
    let x = store.blob("x");
    let tb = store.tag(x, ObjectType::Blob, "blob");
    let c = store.commit(t, &[], 1);
    let g1 = store.tag(c, ObjectType::Commit, "g1");
    let g2 = store.tag(g1, ObjectType::Tag, "g2");
    let s = store.select(&[tt, tb, g2], &[], false).unwrap();

    assert_eq!(
        s.asked,
        [
            Asked::Expand(vec![tt, tb, g2]),
            Asked::Look(vec![tt, tb, g2]),
            Asked::Expand(vec![t, x, g1]),
            Asked::Look(vec![t, x, g1]),
            Asked::Expand(vec![c]),
            Asked::Look(vec![c]),
            Asked::Trees(vec![t]),
        ]
    );
    assert_eq!(s.selected, [tt, tb, g2, x, g1, c, t, f]);
}

#[test]
fn a_gitlink_names_nothing_to_send() {
    let mut store = Store::default();
    let f = store.blob("f");
    let other = ObjectId([0x5e; 20]);
    let t = store.tree(&[("160000", "sub", other), (FILE, "f", f)]);
    let c = store.commit(t, &[], 1);
    let s = store.select(&[c], &[], false).unwrap();

    assert_eq!(s.selected, [c, t, f]);
    assert_eq!(
        s.asked,
        [
            Asked::Expand(vec![c]),
            Asked::Look(vec![c]),
            Asked::Trees(vec![t]),
        ]
    );
}

#[test]
fn a_tree_the_client_has_is_neither_sent_nor_read_again() {
    let mut store = Store::default();
    let s = store.blob("s");
    let d = store.tree(&[(FILE, "s", s)]);
    let b1 = store.blob("1");
    let b2 = store.blob("2");
    let t1 = store.tree(&[(DIR, "d", d), (FILE, "f", b1)]);
    let t2 = store.tree(&[(DIR, "d", d), (FILE, "f", b2)]);
    let c1 = store.commit(t1, &[], 1);
    let c2 = store.commit(t2, &[c1], 2);
    let sel = store.select(&[c2], &[c1], false).unwrap();

    assert_eq!(
        sel.asked,
        [
            Asked::Look(vec![c1, c2]),
            Asked::Trees(vec![t1]),
            Asked::Trees(vec![d]),
            Asked::Trees(vec![t2]),
        ]
    );
    assert_eq!(sel.selected, [c2, t2, b2]);
    assert_eq!(sel.known, set(&[t1, d, s, b1]));
}

#[test]
fn a_border_commit_not_read_is_asked_for_as_a_commit_and_missing_makes_nothing_known() {
    let mut store = Store::default();
    let f = store.blob("f");
    let t = store.tree(&[(FILE, "f", f)]);
    let gone = ObjectId([0x99; 20]);
    let w = store.commit(t, &[gone], 2);
    let s = store.select(&[w], &[gone], false).unwrap();

    assert_eq!(
        s.asked,
        [
            Asked::Look(vec![gone, w]),
            Asked::Commits(vec![gone]),
            Asked::Trees(vec![t]),
        ]
    );
    assert_eq!(s.selected, [w, t, f]);
    assert_eq!(s.known, BTreeSet::new());
}

#[test]
fn include_tag_follows_a_chain_of_100_tags_to_its_end_and_not_one_of_101() {
    for (links, sent) in [(100, true), (101, false)] {
        let mut store = Store::default();
        let t = store.tree(&[]);
        let c = store.commit(t, &[], 1);
        let mut tags = vec![store.tag(c, ObjectType::Commit, "t1")];

        for i in 2..=links {
            let inner = *tags.last().unwrap();

            tags.push(store.tag(inner, ObjectType::Tag, &format!("t{i}")));
        }

        store.tag_refs = vec![*tags.last().unwrap()];

        let s = store.select(&[c], &[], true).unwrap();
        let tagged: Vec<ObjectId> = s.selected[2..].to_vec();
        let reads = s
            .asked
            .iter()
            .filter(|a| matches!(a, Asked::Tags(_)))
            .count();

        assert_eq!(reads, 100, "{links}");

        if sent {
            let mut outer_first = tags.clone();

            outer_first.reverse();
            assert_eq!(tagged, outer_first);
        } else {
            assert_eq!(tagged, Vec::<ObjectId>::new());
        }
    }
}

#[test]
fn include_tag_hands_out_a_tag_two_tags_name_once() {
    let mut store = Store::default();
    let t = store.tree(&[]);
    let c = store.commit(t, &[], 1);
    let g = store.tag(c, ObjectType::Commit, "g");
    let a = store.tag(g, ObjectType::Tag, "a");
    let b = store.tag(g, ObjectType::Tag, "b");

    store.tag_refs = vec![a, b];

    let s = store.select(&[c], &[], true).unwrap();

    assert_eq!(
        s.asked[3..],
        [
            Asked::TagRefs,
            Asked::Tags(vec![a, b]),
            Asked::Tags(vec![g]),
            Asked::Tags(vec![c]),
        ]
    );
    assert_eq!(s.selected, [c, t, a, b, g]);
}

#[test]
fn a_tag_ref_whose_object_line_cannot_be_read_is_passed_over() {
    let mut store = Store::default();
    let t = store.tree(&[]);
    let c = store.commit(t, &[], 1);
    let bad = store.put(ObjectType::Tag, b"objec nothing\n".to_vec());

    store.tag_refs = vec![bad];

    assert_eq!(store.select(&[c], &[], true).unwrap().selected, [c, t]);
}

/// The error a selection of `wants` beyond `common` in `store` ends with.
fn refused(store: &Store, wants: &[ObjectId], common: &[ObjectId]) -> WalkError {
    match store.select(wants, common, false) {
        Ok(s) => panic!("selected {:?}", s.selected),
        Err(e) => e,
    }
}

#[test]
fn a_commit_or_tree_the_wants_reach_that_is_not_stored_is_absent() {
    let mut store = Store::default();
    let f = store.blob("f");
    let t = store.tree(&[(FILE, "f", f)]);
    let gone = ObjectId([0x99; 20]);
    let orphan = store.commit(t, &[gone], 1);
    let no_tree = store.commit(gone, &[], 1);

    // A clone: the parents index names the missing parent, and nothing stores it.
    for want in [orphan, no_tree] {
        let e = refused(&store, &[want], &[]);

        assert_eq!(e, WalkError::Absent { id: gone });
        assert_eq!(
            (e.code(), e.blame()),
            ("walk.absent", grove_format::Blame::Input)
        );
    }

    // In an incremental fetch too, where no expansion names the parent first.
    let base = store.commit(t, &[], 0);
    let child = store.commit(t, &[base, gone], 2);

    assert_eq!(
        refused(&store, &[child], &[base]),
        WalkError::Absent { id: gone }
    );
}

#[test]
fn a_tree_to_send_that_is_a_commit_is_partial_and_one_the_client_has_is_passed_over() {
    let mut store = Store::default();
    let empty = store.tree(&[]);
    let inner = store.commit(empty, &[], 1);
    let t = store.tree(&[(DIR, "d", inner)]);
    let base = store.commit(t, &[], 1);
    let want = store.commit(t, &[], 2);

    assert_eq!(
        refused(&store, &[want], &[]),
        WalkError::Partial { id: inner }
    );

    let child = store.commit(empty, &[base], 3);
    let s = store.select(&[child], &[base], false).unwrap();

    assert_eq!(s.selected, [child, empty]);
    assert_eq!(s.known, set(&[t, inner]));
}

#[test]
fn a_bad_commit_or_tag_the_wants_reach_is_refused() {
    let mut store = Store::default();
    let no_tree = store.put(
        ObjectType::Commit,
        b"author a <a> 1 +0000\ncommitter a <a> 1 +0000\n\nm".to_vec(),
    );
    let bad_parent = store.put(
        ObjectType::Commit,
        format!("tree {}\nparent xyz\n\nm", ObjectId::ZERO).into_bytes(),
    );
    let bad_tag = store.put(ObjectType::Tag, b"type commit\n".to_vec());

    for (want, code) in [
        (no_tree, "walk.bad_commit"),
        (bad_parent, "walk.bad_commit"),
        (bad_tag, "walk.bad_tag"),
    ] {
        assert_eq!(refused(&store, &[want], &[]).code(), code);
    }
}

/// A selection of the line's C3 beyond C1, stepped once: C1 and C3 out.
fn begun(l: &Line) -> Select {
    let mut select = Select::new(&[l.c[2]], &[l.c[0]], false, NO_LIMIT).unwrap();

    assert_eq!(
        select.step(400).unwrap(),
        SelectStep::Look(&[l.c[0], l.c[2]])
    );

    select
}

#[test]
fn an_answer_not_asked_for_or_given_twice_is_unasked_and_breaks_the_selection() {
    let l = line();
    let body = |i: usize| Found::Body(Read::Commit, &l.store.objects[&l.c[i]].1);

    let mut select = begun(&l);

    assert_eq!(
        select.answer(l.c[1], body(1)),
        Err(WalkError::Unasked { id: l.c[1] })
    );
    assert_eq!(select.step(400), Err(WalkError::Broken));

    let mut select = begun(&l);

    select.answer(l.c[0], body(0)).unwrap();
    assert_eq!(
        select.answer(l.c[0], body(0)),
        Err(WalkError::Unasked { id: l.c[0] })
    );
    assert_eq!(select.answer(l.c[2], body(2)), Err(WalkError::Broken));
}

#[test]
fn an_answer_the_selection_cannot_go_on_from_is_partial() {
    let l = line();

    for found in [
        Found::Spent,
        Found::Whole(ObjectType::Commit),
        Found::Unread(ObjectType::Commit),
        Found::Unread(ObjectType::Tag),
    ] {
        let mut select = begun(&l);

        assert_eq!(
            select.answer(l.c[2], found),
            Err(WalkError::Partial { id: l.c[2] }),
            "{found:?}"
        );
    }
}

#[test]
fn a_page_not_asked_for_is_refused() {
    let l = line();
    let mut select = begun(&l);

    assert_eq!(select.page(Page::Last(&[])), Err(WalkError::UnaskedPage));
    assert_eq!(select.check_unbroken(), Err(WalkError::Broken));

    // A clone's expansion is taken only once it is asked for, and only until its last page.
    let mut clone = Select::new(&[l.c[2]], &[], false, NO_LIMIT).unwrap();

    assert_eq!(clone.page(Page::More(&[])), Err(WalkError::UnaskedPage));

    let mut clone = Select::new(&[l.c[2]], &[], false, NO_LIMIT).unwrap();

    assert_eq!(clone.step(400).unwrap(), SelectStep::Expand(&[l.c[2]]));
    clone.page(Page::Last(&[l.c[2]])).unwrap();
    assert_eq!(clone.page(Page::Last(&[])), Err(WalkError::UnaskedPage));
}

#[test]
fn what_was_selected_is_said_only_once_done_and_never_after_an_error() {
    let l = line();
    let select = begun(&l);

    assert_eq!(select.selected(), Err(WalkError::Unfinished));
    assert!(matches!(select.known(), Err(WalkError::Unfinished)));
    assert!(matches!(select.plan(false), Err(WalkError::Unfinished)));

    let mut select = begun(&l);

    select.answer(l.c[2], Found::Spent).unwrap_err();

    assert_eq!(select.selected(), Err(WalkError::Broken));
    assert!(matches!(select.known(), Err(WalkError::Broken)));
    assert_eq!(select.page(Page::Last(&[])), Err(WalkError::Broken));
    assert!(matches!(select.plan(false), Err(WalkError::Broken)));
}

/// `levels` of two merges each of the two below, every commit of one tree, which names one
/// subtree twice at each of `depth` levels: 2^levels paths to the first commits and 2^depth to
/// the blob.
fn ladder(levels: usize, depth: usize) -> (Store, ObjectId, ObjectId) {
    let mut store = Store::default();
    let f = store.blob("f");
    let mut tree = store.tree(&[(FILE, "f", f)]);

    for _ in 0..depth {
        tree = store.tree(&[(DIR, "a", tree), (DIR, "b", tree)]);
    }

    let first = store.commit(tree, &[], 0);
    let (mut a, mut b) = (first, store.commit(tree, &[], 1));

    for i in 0..levels as u64 {
        (a, b) = (
            store.commit(tree, &[a, b], 2 + i),
            store.commit(tree, &[b, a], 2 + i),
        );
    }

    (store, a, first)
}

/// The walk's own counter of work, not a count of instructions: it holds the walk to its claim
/// that each object and name is handled a bounded number of times, whatever the paths.
#[test]
fn many_paths_to_the_same_commits_and_trees_cost_work_linear_in_the_graph() {
    let work = |levels: usize, depth: usize, incremental: bool| {
        let (store, tip, first) = ladder(levels, depth);
        let common: &[ObjectId] = if incremental { &[first] } else { &[] };

        store.select(&[tip], common, false).unwrap().select.work()
    };

    for incremental in [false, true] {
        let by_levels = [10, 20, 30].map(|l| work(l, 8, incremental));
        let by_depth = [10, 20, 30].map(|d| work(8, d, incremental));

        assert_eq!(
            by_levels[2] - by_levels[1],
            by_levels[1] - by_levels[0],
            "{incremental}"
        );
        assert_eq!(
            by_depth[2] - by_depth[1],
            by_depth[1] - by_depth[0],
            "{incremental}"
        );
    }
}

#[test]
fn a_limit_too_small_is_too_large_and_one_large_enough_makes_the_same_selection() {
    let (store, tip, first) = ladder(6, 4);
    let whole = store.select(&[tip], &[first], true).unwrap();

    for max_bytes in (0..20_000).step_by(97) {
        let limits = Limits { max_bytes };

        store.peak.set(0);

        match store.select_with(&[tip], &[first], true, 400, limits) {
            Ok(s) => assert_eq!(s.selected, whole.selected, "{max_bytes}"),
            Err(e) => assert_eq!(e, WalkError::TooLarge { max: max_bytes }),
        }

        // Between calls, refused or not, it never held more than the limit.
        assert!(
            store.peak.get() <= max_bytes,
            "{max_bytes}: {}",
            store.peak.get()
        );
    }
}

#[test]
fn a_clone_holds_under_200_bytes_a_commit_as_it_walks_history_and_under_100_an_object_after() {
    // 2,000 commits in a line, each of its own tree of one blob: 6,000 objects.
    let mut store = Store::default();
    let mut parents = vec![];
    let mut tip = ObjectId::ZERO;

    for i in 0..2000u64 {
        let b = store.blob(&format!("{i}"));
        let t = store.tree(&[(FILE, "f", b)]);

        tip = store.commit(t, &parents, i);
        parents = vec![tip];
    }

    let mut select = Select::new(&[tip], &[], false, NO_LIMIT).unwrap();
    let (mut history, mut trees) = (0, 0);

    loop {
        let (ask, ids) = match select.step(400).unwrap() {
            SelectStep::Done => break,
            SelectStep::Expand(ids) => {
                let ids = store.ancestors(ids);

                select.page(Page::Last(&ids)).unwrap();
                continue;
            }
            SelectStep::Look(ids) => (Asked::Look(vec![]), ids.to_vec()),
            SelectStep::Trees(ids) => (Asked::Trees(vec![]), ids.to_vec()),
            step @ (SelectStep::Commits(_)
            | SelectStep::TagRefs
            | SelectStep::Tags(_)
            | SelectStep::Wait) => panic!("{step:?}"),
        };
        let looked = matches!(ask, Asked::Look(_));

        for id in ids {
            select.answer(id, store.found(&ask, &id)).unwrap();
        }

        if looked {
            history = history.max(select.bytes());
        } else {
            trees = trees.max(select.bytes());
        }
    }

    let done = select.bytes();

    println!(
        "history {history} ({} a commit), trees {trees} ({} an object), done {done} ({} an object)",
        history / 2000,
        trees / 6000,
        done / 6000
    );
    assert!(history < 2000 * 200, "{history}");
    assert!(trees < 6000 * 100, "{trees}");
    assert!(done < 6000 * 100, "{done}");
}

/// A commit of a root tree R holding T twice, as a file (`f`) and as a directory (`d`), in
/// the order `file_first` says (by name); T holds the blob B. The ids: the commit, R, T, B.
fn twice(store: &mut Store, file_first: bool, time: u64) -> [ObjectId; 4] {
    let b = store.blob("b");
    let t = store.tree(&[(FILE, "child", b)]);
    let (file, dir) = if file_first { ("a", "b") } else { ("b", "a") };
    let r = store.tree(&[(FILE, file, t), (DIR, dir, t)]);

    [store.commit(r, &[], time), r, t, b]
}

#[test]
fn an_id_one_tree_names_as_a_file_and_as_a_directory_is_refused_in_either_order() {
    for file_first in [true, false] {
        let mut store = Store::default();
        let [c, _, t, _] = twice(&mut store, file_first, 1);

        assert_eq!(
            refused(&store, &[c], &[]),
            WalkError::FileAndTree { id: t },
            "{file_first}"
        );
    }
}

#[test]
fn an_id_named_as_a_file_and_as_a_directory_at_two_levels_is_refused_either_way_round() {
    for file_deeper in [true, false] {
        let mut store = Store::default();
        let b = store.blob("b");
        let t = store.tree(&[(FILE, "child", b)]);
        let (mode_deep, mode_top) = if file_deeper {
            (FILE, DIR)
        } else {
            (DIR, FILE)
        };
        let d = store.tree(&[(mode_deep, "x", t)]);
        let r = store.tree(&[(DIR, "a", d), (mode_top, "t", t)]);
        let c = store.commit(r, &[], 1);

        assert_eq!(
            refused(&store, &[c], &[]),
            WalkError::FileAndTree { id: t },
            "{file_deeper}"
        );
    }
}

#[test]
fn the_clients_side_refuses_an_id_named_both_ways_too() {
    for file_first in [true, false] {
        let mut store = Store::default();
        let [c1, ..] = twice(&mut store, file_first, 1);
        let new = store.blob("new");
        let t2 = store.tree(&[(FILE, "new", new)]);
        let c2 = store.commit(t2, &[c1], 2);

        assert!(
            matches!(refused(&store, &[c2], &[c1]), WalkError::FileAndTree { .. }),
            "{file_first}"
        );
    }
}

#[test]
fn a_tree_sent_from_or_known_whole_that_a_tree_names_as_a_file_is_refused() {
    // A wanted tag of T, a tree, and a commit whose tree names T as a file.
    let mut store = Store::default();
    let b = store.blob("b");
    let t = store.tree(&[(FILE, "child", b)]);
    let r = store.tree(&[(FILE, "f", t)]);
    let c = store.commit(r, &[], 1);
    let tag = store.tag(t, ObjectType::Tree, "t");

    assert_eq!(
        refused(&store, &[tag, c], &[]),
        WalkError::FileAndTree { id: t }
    );

    // The client has C1 of tree R1; what is sent names R1 as a file.
    let mut store = Store::default();
    let one = store.blob("1");
    let r1 = store.tree(&[(FILE, "f", one)]);
    let c1 = store.commit(r1, &[], 1);
    let r2 = store.tree(&[(FILE, "old", r1)]);
    let c2 = store.commit(r2, &[c1], 2);

    assert_eq!(
        refused(&store, &[c2], &[c1]),
        WalkError::FileAndTree { id: r1 }
    );
}

#[test]
fn a_missing_commit_the_wants_meet_that_the_clients_walk_reaches_later_is_passed_over() {
    // W's parent M is not stored. The wants' walk looks M up in its second round; the
    // client's, from H through G1 and G2 (all newer than W), marks M had in its third.
    let mut store = Store::default();
    let m = ObjectId([0x99; 20]);
    let tree = |store: &mut Store, name: &str| {
        let b = store.blob(name);

        store.tree(&[(FILE, "f", b)])
    };
    let tw = tree(&mut store, "w");
    let w = store.commit(tw, &[m], 100);
    let tg2 = tree(&mut store, "g2");
    let g2 = store.commit(tg2, &[m], 200);
    let tg1 = tree(&mut store, "g1");
    let g1 = store.commit(tg1, &[g2], 200);
    let th = tree(&mut store, "h");
    let h = store.commit(th, &[g1], 200);
    let s = store.select(&[w], &[h], false).unwrap();
    let bw = grove_format::object::hash(ObjectType::Blob, b"w");

    assert_eq!(
        s.asked[..3],
        [
            Asked::Look(vec![h, w]),
            Asked::Look(vec![g1, m]),
            Asked::Look(vec![g2]),
        ]
    );
    assert_eq!(s.selected, [w, tw, bw]);
}

#[test]
fn a_commit_the_clients_walk_cannot_read_is_refused() {
    let mut store = Store::default();
    let t = store.tree(&[]);
    let bad = store.put(
        ObjectType::Commit,
        format!("tree {t}\nparent xyz\n\nm").into_bytes(),
    );
    let h = store.commit(t, &[bad], 2);
    let w = store.commit(t, &[], 3);

    assert_eq!(refused(&store, &[w], &[h]).code(), "walk.bad_commit");
}

#[test]
fn a_border_commit_read_for_its_tree_that_cannot_be_read_is_refused() {
    // P is the client's and W's parent; it is not found as history is walked, so the border
    // asks for it again, and gets a body with no tree line.
    let mut store = Store::default();
    let t = store.tree(&[]);
    let p = ObjectId([0x77; 20]);
    let w = store.commit(t, &[p], 2);
    let body = &store.objects[&w].1;
    let mut select = Select::new(&[w], &[p], false, NO_LIMIT).unwrap();

    assert_eq!(select.step(400).unwrap(), SelectStep::Look(&[p, w]));
    select.answer(p, Found::Missing).unwrap();
    select.answer(w, Found::Body(Read::Commit, body)).unwrap();
    assert_eq!(select.step(400).unwrap(), SelectStep::Commits(&[p]));
    assert_eq!(
        select
            .answer(p, Found::Body(Read::Commit, b"parent 0000\n\nm"))
            .map_err(|e| e.code()),
        Err("walk.bad_commit")
    );
    assert_eq!(select.step(400), Err(WalkError::Broken));
}

#[test]
fn an_expansion_handed_in_a_page_of_one_id_at_a_time_makes_the_same_selection() {
    let (store, tip, _) = ladder(5, 3);
    let whole = store.select(&[tip], &[], true).unwrap();
    let paged = Store {
        page: 1,
        objects: store.objects.clone(),
        ..Store::default()
    }
    .select(&[tip], &[], true)
    .unwrap();

    assert_eq!(paged.asked, whole.asked);
    assert_eq!(paged.selected, whole.selected);
}

#[test]
fn a_directory_of_mode_040000_is_gone_into_as_git_goes_into_it() {
    let mut store = Store::default();
    let b = store.blob("b");
    let d = store.tree(&[(FILE, "b", b)]);
    let r = store.tree(&[("040000", "d", d)]);
    let c = store.commit(r, &[], 1);

    assert_eq!(
        store.select(&[c], &[], false).unwrap().selected,
        [c, r, d, b]
    );
}

#[test]
fn a_parent_and_a_tags_object_in_uppercase_hex_are_followed_as_git_reads_them() {
    let mut store = Store::default();
    let t = store.tree(&[]);
    let p = store.commit(t, &[], 1);
    let upper = p.to_string().to_uppercase();
    let c = store.put(
        ObjectType::Commit,
        format!("tree {t}\nparent {upper}\ncommitter c <c> 2 +0000\n\nm\n").into_bytes(),
    );
    let tag = store.put(
        ObjectType::Tag,
        format!(
            "object {}\ntype commit\ntag v\n\nm\n",
            c.to_string().to_uppercase()
        )
        .into_bytes(),
    );

    assert_eq!(
        store.select(&[tag], &[], false).unwrap().selected,
        [tag, c, p, t]
    );
}
